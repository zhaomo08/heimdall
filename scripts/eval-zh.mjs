// 同一份代码与查询，分别跑词法、MiniLM、中文 BGE。临时 HOME 不改日常索引。
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "bin/heimdall.js");
const files = join(root, "bin/lib");
const cases = JSON.parse(readFileSync(join(root, "eval/context-zh.json")));
const home = mkdtempSync(join(tmpdir(), "heimdall-zh-"));
const env = { ...process.env, HOME: home, HEIMDALL_BACKEND: "sqlite",
  GRAFT: join(root, "bin/graft-lite.mjs"), GRAFT_DB: join(home, ".graft/graft.db"),
  HEIMDALL_VECTOR_STRICT: "1",
  HEIMDALL_MEMMY_ROOT: process.env.HEIMDALL_MEMMY_ROOT || join(homedir(), "AI/memmy-agent") };
function run(...args) {
  return execFileSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: "utf8" });
}
try {
  mkdirSync(join(home, ".heimdall"));
  writeFileSync(join(home, ".heimdall/config.json"), JSON.stringify({ backend: "sqlite", roots: { [files]: "file" } }));
  run("daemon", "--once", "--scan");
  for (const mode of ["lexical", "minilm", "bge-small-zh"]) {
    env.HEIMDALL_VECTOR_MODEL = mode;
    env.HEIMDALL_MODELS = process.env.HEIMDALL_MODELS ||
      join(homedir(), mode === "bge-small-zh" ? ".heimdall/models" : ".memmy/memory-service/model-cache");
    env.HEIMDALL_VECTOR = mode === "lexical" ? "0" : "1";
    if (mode !== "lexical" && !JSON.parse(run("vector-index", files)).total) throw Error("测试索引为空");
    const scores = [];
    for (const [query, target] of cases) {
      const start = performance.now();
      const { results } = JSON.parse(run("search", query, "--json", "-n", "3"));
      const rank = results.findIndex(hit => basename(hit.path || "") === target) + 1;
      scores.push({ target, rank, strong: rank > 0 && results[rank-1].verdict === "STRONG",
        ms: Math.round(performance.now() - start) });
    }
    const times = scores.map(s => s.ms).sort((a,b) => a-b);
    console.log(JSON.stringify({ mode, total: scores.length, top1: scores.filter(s=>s.rank===1).length,
      top3: scores.filter(s=>s.rank>0).length, strong: scores.filter(s=>s.strong).length,
      medianMs: (times[Math.floor((times.length-1)/2)] + times[Math.floor(times.length/2)]) / 2, scores }));
  }
} finally { rmSync(home, { recursive: true, force: true }); }
