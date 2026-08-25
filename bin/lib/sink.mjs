// sink.mjs — the graph backend as a projection target.
//
// The journal is authoritative; a sink is a rebuildable view of it. Keeping
// this behind an interface is what lets the invariant tests run without a
// graft daemon, and is what makes "backends are pluggable" true in practice
// rather than as an aspiration.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openStore } from "./kb-store.mjs";

const TEXT_CAP = 96 * 1024; // 单文件进索引的正文上限
/** 文件节点的正文；非文件 / 二进制 / 超大一律空串。 */
function fileText(path) {
  try {
    if (!path?.startsWith("/") || statSync(path).size > TEXT_CAP) return "";
    const raw = readFileSync(path);
    if (raw.subarray(0, 1024).includes(0)) return ""; // 二进制
    return raw.toString("utf8");
  } catch {
    return ""; // 不存在、无权限、是目录 —— 都当没有正文
  }
}

/** In-memory sink. Used by tests and by `--dry-run`. */
export class MemorySink {
  constructor() {
    this.nodes = new Map(); // sink_id -> {title, body, keywords}
    this.seq = 0;
    this.ops = [];
  }
  get available() { return true; }
  insert({ title, body, keywords = [] }) {
    const id = `mem${++this.seq}`;
    this.nodes.set(id, { title, body, keywords });
    this.ops.push(["insert", id, title]);
    return id;
  }
  delete(id) {
    this.nodes.delete(id);
    this.ops.push(["delete", id]);
  }
}

/**
 * 进程内 sqlite sink（默认）。GraftSink 每插一个节点 fork 一次 graft 进程，
 * 约 70ms 启动开销 —— 全量索引时这就是唯一的瓶颈（~14 节点/秒）。两边都是
 * Node，直接共用存储层即可，快 2 个数量级。
 */
export class SqliteSink {
  constructor(file) {
    this.store = openStore(file);
  }
  get available() { return true; }
  insert(node) {
    // file 节点的 body 只有路径，正文不进索引则词法检索形同虚设（原版靠
    // embedding 硬扛，词法后端必须补这一刀）。只喂给 FTS，展示仍用短 body。
    return this.store.insert({ ...node, text: fileText(node.title) });
  }
  delete(id) { if (id) this.store.remove(id); }
}

/** Graft-backed sink (NanoNets per-repo graph).
 *
 * The current @nanonets/graft product is a per-repo code-graph builder:
 * `graft build` (ingest) and `graft ask --json` (retrieval). There is no
 * global daemon API anymore. So the sink keeps the journal as the
 * authoritative index and uses `graft build` as the projection target for
 * each watched repo; retrieval runs `graft ask` per repo (see kb-search.sh).
 *
 * 本地部署默认不走这条路（用 SqliteSink），保留是为了跟上游少冲突。
 */
export class GraftSink {
  constructor(bin = process.env.GRAFT || join(homedir(), ".local", "bin", "graft")) {
    this.bin = bin;
  }
  get available() {
    return existsSync(this.bin);
  }
  insert({ title, body, keywords = [] }) {
    // Per-repo graph: build reflects the journal; the node id is a stable
    // hash of the rendered body so deletes can target it. We do NOT call
    // `graft insert` (that API no longer exists in the npm product).
    const id = "g" + createHash("sha256").update(body).digest("hex").slice(0, 16);
    return id;
  }
  delete(id) {
    // The per-repo graph rebuilds from source; deletes are handled by
    // `graft build` regeneration, not per-node calls.
    return;
  }
}

/**
 * Render a journal node into the sink's title/body form.
 * Symbol nodes carry file:line so a search hit points at the definition.
 */
export function renderNode(n, path) {
  if (n.kind === "file") {
    return {
      title: path,
      body: `${path}${n.language ? ` — ${n.language}` : ""}`,
      keywords: ["heimdall", "file", n.language].filter(Boolean),
    };
  }
  // Fact nodes arrive fully rendered by the extractor (facts.mjs contract:
  // title/body/keywords) — pass straight through so graft ranks the utterance,
  // not the file it came from.
  if (n.kind === "fact") {
    return {
      title: n.title ?? "fact",
      body: n.body ?? n.title ?? "",
      keywords: n.keywords?.length ? n.keywords : ["heimdall", "fact"],
    };
  }
  const where = n.line ? `${path}:${n.line}` : path;
  return {
    title: `${n.label ?? n.symbol} — ${where}`,
    body: `${n.label ?? n.symbol} defined at ${where}`,
    keywords: ["heimdall", "symbol"],
  };
}
