// 使用仅包含本仓库 bin/lib 的隔离索引，对相同查询分别运行词法和融合检索。
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const cli = fileURLToPath(new URL("../bin/heimdall.js", import.meta.url));
const cases = JSON.parse(readFileSync(new URL("../eval/context-holdout.json", import.meta.url)));
for (const mode of ["0", "1"]) {
  let top3 = 0;
  const times = [];
  for (const [query, target] of cases) {
    const start = performance.now();
    const output = execFileSync(process.execPath, [cli, "search", query, "--json", "-n", "3"], {
      env: { ...process.env, HEIMDALL_VECTOR: mode }, encoding: "utf8"
    });
    times.push(Math.round(performance.now() - start));
    const hits = JSON.parse(output).results.map(r => basename(r.path || ""));
    if (hits.includes(target)) top3++;
    console.log(query, hits);
  }
  times.sort((a,b)=>a-b);
  console.log({ mode, top3, total: cases.length, medianMs: (times[Math.floor((times.length-1)/2)] + times[Math.floor(times.length/2)]) / 2 });
}
