// 显式构建的本机派生缓存。只读已入库源码，不下载模型，不修改 journal 或图。
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { acceptsHint } from "./edit-events.mjs";
import { loadConfig, watchRoots } from "./depth.mjs";
import { Lock } from "./lock.mjs";
import { dbPath } from "./kb-store.mjs";
import { expandQuery } from "./query-expansion.mjs";

const zh = process.env.HEIMDALL_VECTOR_MODEL === "bge-small-zh";
const MODEL = zh ? "Xenova/bge-small-zh-v1.5" : "Xenova/all-MiniLM-L6-v2";
const cachePath = () => join(homedir(), ".heimdall", zh ? "code-bge-small-zh-v1.5-q8.db" : "code-minilm-q8-v1.db");

async function localEmbedder() {
  const base = process.env.HEIMDALL_MEMMY_ROOT || join(homedir(), "AI/memmy-agent");
  const models = process.env.HEIMDALL_MODELS || join(homedir(), zh ? ".heimdall/models" : ".memmy/memory-service/model-cache");
  if (!isAbsolute(base) || !isAbsolute(models) ||
      !existsSync(join(models, MODEL, "onnx/model_quantized.onnx"))) throw Error("本机未安装向量模型");
  const require = createRequire(join(base, "Memory/package.json"));
  const { env, pipeline } = require("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.localModelPath = models;
  env.useFSCache = false;
  const embed = await pipeline("feature-extraction", MODEL, { dtype: "q8", device: "cpu", local_files_only: true });
  const run = async texts => {
    const tensor = await embed(texts, { pooling: zh ? "cls" : "mean", normalize: true });
    try { return tensor.tolist(); } finally { tensor.dispose(); }
  };
  run.dispose = () => embed.dispose();
  return run;
}

function source(path, config) {
  if (!/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cpp|h|rb|sh|vue|sql)$/i.test(path) ||
      !acceptsHint(path, config)) return;
  try {
    if (statSync(path).size > 262144) return;
    const bytes = readFileSync(path);
    if (bytes.includes(0)) return;
    return { hash: createHash("sha256").update(bytes).digest("hex"),
      text: path.split("/").slice(-3).join(" ") + "\n" + bytes.toString("utf8", 0, 1400) };
  } catch { return; }
}

export async function buildVectors(dir, { config = loadConfig(), cache = cachePath(),
    index = dbPath(), embedder = localEmbedder } = {}) {
  if (!dir || !watchRoots(config).length || !acceptsHint(resolve(dir), config, true) ||
      !statSync(dir).isDirectory()) throw Error("请指定受监听的源码目录");
  const prefix = resolve(dir) + "/";
  const lock = new Lock(cache + ".lock");
  if (!lock.acquire()) throw Error("向量缓存正在更新");
  let db, kb, embed;
  try {
    kb = new DatabaseSync(index, { readOnly: true });
    db = new DatabaseSync(cache);
    db.exec("CREATE TABLE IF NOT EXISTS vectors(path TEXT PRIMARY KEY, id TEXT, hash TEXT, vec BLOB)");
    const prior = db.prepare("SELECT hash,vec FROM vectors WHERE path=?");
    const put = db.prepare("INSERT OR REPLACE INTO vectors VALUES(?,?,?,?)");
    const files = kb.prepare("SELECT id,title,keywords FROM nodes WHERE instr(title,?)=1").all(prefix);
    let updated = 0, reused = 0;
    const keep = new Set();
    db.exec("BEGIN IMMEDIATE");
    for (const { id, title: path, keywords } of files) {
      if (!JSON.parse(keywords).includes("file") || keep.has(path)) continue;
      const data = source(path, config);
      if (!data) continue;
      keep.add(path);
      const row = prior.get(path);
      if (row?.hash === data.hash) {
        put.run(path, id, data.hash, row.vec);
        reused++;
      } else {
        embed ??= await embedder();
        const [vec] = await embed([data.text]);
        put.run(path, id, data.hash, Float32Array.from(vec));
        updated++;
      }
    }
    const remove = db.prepare("DELETE FROM vectors WHERE path=?");
    for (const {path} of db.prepare("SELECT path FROM vectors WHERE instr(path,?)=1").all(prefix)) {
      if (!keep.has(path)) remove.run(path);
    }
    db.exec("COMMIT");
    return { updated, reused, total: keep.size };
  } finally {
    db?.close();
    kb?.close();
    lock.release();
    await embed?.dispose?.();
  }
}

// 每个文件在每条召回通道只记一次。保留词法通道的符号位置，最终可信度交由磁盘复核。
export function fuseRanks(lexical, semantic, limit) {
  const ranked = new Map();
  for (const list of [lexical, semantic]) {
    const seen = new Set();
    for (const hit of list) {
      const path = hit.keywords?.includes("symbol") ? hit.title.split(" — ").at(-1).replace(/:\d+$/, "") : hit.title;
      if (seen.has(path)) continue;
      seen.add(path);
      if (!ranked.has(path)) ranked.set(path, { ...hit, score: 0 });
      ranked.get(path).score += 1 / (60 + seen.size);
    }
  }
  return [...ranked.values()].sort((a,b) => b.score - a.score).slice(0, limit);
}

export async function vectorRetrieve(store, query, lexical, limit, scope, {
  cache = cachePath(), config = loadConfig(), embedder = localEmbedder
} = {}) {
  if (!existsSync(cache) || !watchRoots(config).length) return lexical;
  const db = new DatabaseSync(cache, { readOnly: true });
  let embed;
  try {
    embed = await embedder();
    const [q] = await embed([expandQuery(query)]);
    const best = [];
    for (const row of db.prepare("SELECT * FROM vectors WHERE instr(lower(path),lower(?))>0").iterate(scope)) {
      if (row.vec.byteLength !== q.length * 4) continue;
      const v = new Float32Array(row.vec.buffer, row.vec.byteOffset, q.length);
      const score = q.reduce((sum, x, i) => sum + x * v[i], 0);
      if (score < 0.25 || (best.length >= limit && score <= best.at(-1).score)) continue;
      best.push({ path: row.path, hash: row.hash, id: row.id, score });
      best.sort((a,b) => b.score - a.score);
      if (best.length > limit) best.pop();
    }
    const semantic = [];
    for (const { path, id, hash } of best) {
      const hit = store.get(id);
      if (hit?.title === path && source(path, config)?.hash === hash) semantic.push(hit);
    }
    return semantic.length ? fuseRanks(lexical, semantic, limit) : lexical;
  } finally { db.close(); await embed?.dispose?.(); }
}
