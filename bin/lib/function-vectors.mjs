// 文件哈希决定位置是否仍有效，片段哈希决定向量能否在移动行号后复用。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { pythonWithTreeSitter } from "./depth.mjs";

export function parseFunctions(files, python = pythonWithTreeSitter()) {
  if (!python) throw Error("构建函数索引需要本地 Tree-sitter");
  const script = fileURLToPath(new URL("./function_ranges.py", import.meta.url));
  return JSON.parse(execFileSync(python, ["-I", script], {
    input: JSON.stringify(files.map(f => [extname(f.path).slice(1).toLowerCase(), f.bytes.toString()])),
    maxBuffer: 32 << 20, timeout: 30000, encoding: "utf8",
  }));
}

const splitName = name => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");

function describe(file, part) {
  if (!part.symbol) return file.text;
  const { bytes, path } = file;
  const body = bytes.toString("utf8", part.start, Math.min(part.end, part.start + 800));
  const lines = bytes.toString("utf8", Math.max(0, part.start - 480), part.start).split("\n");
  lines.pop();
  const comments = [];
  while (lines.length && /^\s*(?:\/\/|#|\/\*|\*)/.test(lines.at(-1))) comments.unshift(lines.pop().trim());
  return [splitName(part.symbol), basename(path), ...comments, body].join("\n");
}

export function createFunctionWriter(db, encode) {
  const python = pythonWithTreeSitter();
  if (!python) throw Error("构建函数索引需要本地 Tree-sitter");
  db.exec(`CREATE TABLE IF NOT EXISTS functions(
    path TEXT, id TEXT, hash TEXT, start INTEGER, end INTEGER, symbol TEXT,
    line INTEGER, endLine INTEGER, digest TEXT, vec BLOB, PRIMARY KEY(path,start))`);
  const rows = db.prepare("SELECT start,end,line,endLine,symbol,digest,vec,hash,id FROM functions WHERE path=? ORDER BY start");
  const remove = db.prepare("DELETE FROM functions WHERE path=?");
  const put = db.prepare("INSERT INTO functions VALUES(?,?,?,?,?,?,?,?,?,?)");
  const stats = { functions: 0, fileOnly: 0, unsupported: 0, encoded: 0, reusedVectors: 0 };
  const queue = [];
  async function flush() {
    if (!queue.length) return;
    const batch = queue.splice(0);
    const groups = parseFunctions(batch, python);
    for (const [j, file] of batch.entries()) {
      const { path, id, hash } = file;
      const parts = groups[j] ?? [];
      if (groups[j] === null) stats.unsupported++;
      stats.functions += parts.length;
      if (!parts.length) {
        stats.fileOnly++;
        parts.push({ start: 0, end: 0, symbol: null, line: null, endLine: null });
      }
      const old = rows.all(path);
      if (old.length === parts.length && old.every((r, i) =>
          r.hash === hash && r.id === id && r.symbol === parts[i].symbol &&
          r.start === parts[i].start && r.end === parts[i].end &&
          r.line === parts[i].line && r.endLine === parts[i].endLine)) {
        stats.reusedVectors += parts.length;
        continue;
      }
      const prior = new Map(old.map(r => [r.digest, r.vec]));
      remove.run(path);
      for (let k = 0; k < parts.length; k += 8) {
        const pending = parts.slice(k, k + 8).map(part => {
          const text = describe(file, part);
          const digest = createHash("sha256").update(text).digest("hex");
          return { part, text, digest, vec: prior.get(digest) };
        });
        const missing = pending.filter(p => !p.vec);
        if (missing.length) {
          const vectors = await encode(missing.map(p => p.text));
          if (vectors.length !== missing.length || vectors.some(v => !v.length || !v.every(Number.isFinite))) {
            throw Error("函数向量批次不完整");
          }
          for (const [n, p] of missing.entries()) p.vec = Float32Array.from(vectors[n]);
        }
        stats.encoded += missing.length;
        stats.reusedVectors += pending.length - missing.length;
        for (const { part, digest, vec } of pending) {
          put.run(path, id, hash, part.start, part.end, part.symbol, part.line, part.endLine, digest, vec);
        }
      }
    }
  }
  return {
    stats, flush,
    async add(file) {
      queue.push(file);
      if (queue.length === 12) await flush();
    },
  };
}
