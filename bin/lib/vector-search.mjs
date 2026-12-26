// 显式构建的本机派生缓存。只读已入库源码，不下载模型，不修改 journal 或图。
import { isUtf8 } from "node:buffer";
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
import { expandQuery, identifierTerms } from "./query-expansion.mjs";

const zh = process.env.HEIMDALL_VECTOR_MODEL === "bge-small-zh";
const MODEL = zh ? "Xenova/bge-small-zh-v1.5" : "Xenova/all-MiniLM-L6-v2";
const cachePath = functions => join(homedir(), ".heimdall",
  functions ? `functions-${zh ? "bge-small-zh" : "minilm"}-q8-v1.db` : zh ? "code-bge-small-zh-v1.5-q8.db" : "code-minilm-q8-v1.db");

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
    if (bytes.length > 262144 || bytes.includes(0) || !isUtf8(bytes)) return;
    return { bytes, hash: createHash("sha256").update(bytes).digest("hex"),
      text: path.split("/").slice(-3).join(" ") + "\n" + bytes.toString("utf8", 0, 1400) };
  } catch { return; }
}

export async function buildVectors(dir, { functions = false, config = loadConfig(), cache = cachePath(functions),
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
    const encode = async texts => {
      embed ??= await embedder();
      return embed(texts);
    };
    const writer = functions
      ? (await import("./function-vectors.mjs")).createFunctionWriter(db, encode) : null;
    if (!functions) db.exec("CREATE TABLE IF NOT EXISTS vectors(path TEXT PRIMARY KEY, id TEXT, hash TEXT, vec BLOB)");
    const prior = !functions && db.prepare("SELECT hash,vec FROM vectors WHERE path=?");
    const put = !functions && db.prepare("INSERT OR REPLACE INTO vectors VALUES(?,?,?,?)");
    const files = kb.prepare("SELECT id,title,keywords FROM nodes WHERE instr(title,?)=1").all(prefix);
    let updated = 0, reused = 0;
    const keep = new Set();
    db.exec("BEGIN IMMEDIATE");
    for (const { id, title: path, keywords } of files) {
      if (!JSON.parse(keywords).includes("file") || keep.has(path)) continue;
      const data = source(path, config);
      if (!data) continue;
      keep.add(path);
      if (writer) {
        await writer.add({ path, id, ...data });
        continue;
      }
      const row = prior.get(path);
      if (row?.hash === data.hash) {
        put.run(path, id, data.hash, row.vec);
        reused++;
      } else {
        const [vec] = await encode([data.text]);
        put.run(path, id, data.hash, Float32Array.from(vec));
        updated++;
      }
    }
    await writer?.flush();
    const remove = db.prepare(functions ? "DELETE FROM functions WHERE path=?" : "DELETE FROM vectors WHERE path=?");
    const existing = db.prepare(functions
      ? "SELECT DISTINCT path FROM functions WHERE instr(path,?)=1"
      : "SELECT path FROM vectors WHERE instr(path,?)=1");
    for (const {path} of existing.all(prefix)) {
      if (!keep.has(path)) remove.run(path);
    }
    db.exec("COMMIT");
    return writer ? { total: keep.size, ...writer.stats } : { updated, reused, total: keep.size };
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
      const row = ranked.get(path);
      if (hit.anchor) {
        const {symbol, line} = hit.anchor;
        // 词法符号优先，只有名称和位置都一致时才附加函数范围。
        if (!row.keywords?.includes("symbol") ||
            row.title === `${symbol}() — ${path}:${line}`) row.anchor = hit.anchor;
      }
      row.score += 1 / (60 + seen.size);
    }
  }
  return [...ranked.values()].sort((a,b) => b.score - a.score).slice(0, limit);
}

export async function vectorRetrieve(store, query, lexical, limit, scope, {
  functions = false, cache = cachePath(functions), config = loadConfig(), embedder = localEmbedder
} = {}) {
  if (!existsSync(cache) || !watchRoots(config).length) {
    if (process.env.HEIMDALL_VECTOR_STRICT === "1") throw Error("向量缓存或监听目录不存在");
    return lexical;
  }
  const db = new DatabaseSync(cache, { readOnly: true });
  let embed;
  try {
    embed = await embedder();
    const aliases = functions ? identifierTerms(query) : [];
    const expanded = [expandQuery(query), ...aliases.filter(t => !t.includes("_"))].join(" ");
    const [q] = await embed([expanded]);
    const best = new Map();
    const rows = db.prepare(functions
      ? "SELECT * FROM functions WHERE instr(lower(path),lower(?))>0 ORDER BY path,start"
      : "SELECT * FROM vectors WHERE instr(lower(path),lower(?))>0");
    const exact = new Set(query.toLowerCase().match(/[a-z_][a-z_0-9]{2,}/g));
    for (const row of rows.iterate(scope)) {
      if (row.vec.byteLength !== q.length * 4) continue;
      const v = new Float32Array(row.vec.buffer, row.vec.byteOffset, q.length);
      let score = 0;
      for (let i = 0; i < q.length; i++) score += q[i] * v[i];
      if (row.symbol && exact.has(row.symbol.toLowerCase())) score += 1;
      if (!Number.isFinite(score) || score < 0.25 || score <= (best.get(row.path)?.score ?? -Infinity)) continue;
      const { vec, ...candidate } = row;
      best.set(row.path, { ...candidate, score });
    }
    const semantic = [];
    for (const row of [...best.values()].sort((a,b) => b.score - a.score)) {
      const { path, id, hash, symbol, line, endLine, start, end } = row;
      const hit = store.get(id);
      if (hit?.title !== path || source(path, config)?.hash !== hash) continue;
      semantic.push(symbol ? { ...hit, anchor: { symbol, line, endLine, start, end, hash } } : hit);
      if (semantic.length >= limit) break;
    }
    return semantic.length ? fuseRanks(lexical, semantic, limit) : lexical;
  } finally { db.close(); await embed?.dispose?.(); }
}
