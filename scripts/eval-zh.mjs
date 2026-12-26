// 同一份代码与查询，分别跑词法、MiniLM、中文 BGE。临时 HOME 不改日常索引。
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "bin/heimdall.js");
const files = join(root, "bin/lib");
const depth = process.argv.includes("--symbols") ? "symbol" : "file";
const holdout = process.argv.includes("--holdout");
const cases = JSON.parse(readFileSync(join(root, holdout ? "eval/functions-holdout.json" : "eval/context-zh.json")));
const targets = JSON.parse(readFileSync(join(root, "eval/function-targets.json")));
const home = mkdtempSync(join(tmpdir(), "heimdall-zh-"));
const env = { ...process.env, HOME: home, HEIMDALL_BACKEND: "sqlite",
  GRAFT: join(root, "bin/graft-lite.mjs"), GRAFT_DB: join(home, ".graft/graft.db"),
  HEIMDALL_VECTOR_STRICT: "1",
  HEIMDALL_PYTHON: process.env.HEIMDALL_PYTHON || join(homedir(), ".heimdall/venv/bin/python3"),
  HEIMDALL_MEMMY_ROOT: process.env.HEIMDALL_MEMMY_ROOT || join(homedir(), "AI/memmy-agent") };
function run(...args) {
  return execFileSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: "utf8" });
}
try {
  mkdirSync(join(home, ".heimdall"));
  writeFileSync(join(home, ".heimdall/config.json"), JSON.stringify({ backend: "sqlite", roots: { [files]: depth } }));
  run("daemon", "--once", "--scan");
  for (const mode of ["lexical", "minilm", "bge-small-zh", "minilm-functions", "bge-small-zh-functions"]) {
    const functions = mode.endsWith("-functions");
    env.HEIMDALL_VECTOR_MODEL = mode.replace(/-functions$/, "");
    env.HEIMDALL_MODELS = process.env.HEIMDALL_MODELS ||
      join(homedir(), env.HEIMDALL_VECTOR_MODEL === "bge-small-zh" ? ".heimdall/models" : ".memmy/memory-service/model-cache");
    env.HEIMDALL_VECTOR = mode === "lexical" ? "0" : functions ? "functions" : "1";
    if (mode !== "lexical") {
      const built = JSON.parse(run("vector-index", files, ...(functions ? ["--functions"] : [])));
      if (!built.total || (functions && (!built.functions || built.unsupported))) throw Error("测试索引为空或缺少语言解析器");
    }
    const scores = [];
    for (const [query, target, expected = targets[target]] of cases) {
      const start = performance.now();
      const { results } = JSON.parse(run("search", query, "--json", "-n", "3"));
      const rank = results.findIndex(hit => basename(hit.path || "") === target) + 1;
      const hit = results[rank - 1];
      const symbol = hit?.symbol ?? hit?.title?.match(/^([\w$]+)\(\) — .*:\d+$/)?.[1];
      scores.push({ target, rank, symbol, functionHit: expected.includes(symbol), strong: rank > 0 && results[rank-1].verdict === "STRONG",
        ms: Math.round(performance.now() - start) });
    }
    const times = scores.map(s => s.ms).sort((a,b) => a-b);
    console.log(JSON.stringify({ mode, depth, total: scores.length, top1: scores.filter(s=>s.rank===1).length,
      functionTop3: scores.filter(s=>s.functionHit).length,
      top3: scores.filter(s=>s.rank>0).length, strong: scores.filter(s=>s.strong).length,
      medianMs: (times[Math.floor((times.length-1)/2)] + times[Math.floor(times.length/2)]) / 2, scores }));
  }
} finally { rmSync(home, { recursive: true, force: true }); }
