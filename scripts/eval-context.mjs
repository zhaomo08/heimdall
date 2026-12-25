// 从 linked worktree 调用同一版 CLI，比较主目录和工作区的真实前三命中。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkout } from "../bin/lib/workspace-search.mjs";

const cli = process.env.HEIMDALL_EVAL_CLI || fileURLToPath(new URL("../bin/heimdall.js", import.meta.url));
const { queries } = JSON.parse(readFileSync(new URL("../eval/search-queries.json", import.meta.url), "utf8"));
const { primary, root } = checkout();
for (const cwd of new Set([primary, root])) {
  const ms = [];
  let correct = 0;
  for (const {q, expect} of queries) {
    const start = performance.now();
    const output = execFileSync(process.execPath, [cli,"search",q,"--json"], { cwd, encoding:"utf8" });
    ms.push(Math.round(performance.now() - start));
    const top = JSON.parse(output).results.slice(0,3);
    if (top.some(hit => new RegExp(expect).test(hit.path || hit.title))) correct++;
    else if (process.argv.includes("-v")) console.log(q, top.map(hit => hit.path));
  }
  ms.sort((a,b)=>a-b);
  console.log({ cwd, correct, total: queries.length, medianMs: ms[Math.floor(ms.length/2)], p95Ms: ms[Math.ceil(ms.length*0.95)-1] });
}
