#!/usr/bin/env node
// eval-search.mjs — 对 live 索引跑检索评测集，量化排序质量。
//   node scripts/eval-search.mjs            # 汇总 + 未命中明细
//   node scripts/eval-search.mjs -v         # 每条查询的名次
// 进程内直接调 kb-store 的 search()，不经过 kb-search.sh / verify：测的是召回和排序本身。
// 改检索逻辑、同步上游前后各跑一次，对比 hit@3 / MRR。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../bin/lib/kb-store.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { queries } = JSON.parse(readFileSync(join(ROOT, "eval", "search-queries.json"), "utf8"));
const verbose = process.argv.includes("-v");
const store = openStore();
const K = 10;

const rows = queries.map(({ q, expect, tag }) => {
  const re = new RegExp(expect);
  // 评测集文件逐字包含所有查询，万一被索引会霸占第一名，过滤掉。
  const hits = store.search(q, K + 5).filter((h) => !h.title.includes("/heimdall/eval/")).slice(0, K);
  const i = hits.findIndex((h) => re.test(h.title));
  return { q, tag, rank: i < 0 ? null : i + 1, top: hits[0]?.title ?? "(无结果)" };
});

const summarize = (rs) => {
  const n = rs.length || 1;
  const at = (k) => rs.filter((r) => r.rank && r.rank <= k).length / n;
  const mrr = rs.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / n;
  return `n=${String(rs.length).padStart(2)}  hit@1 ${(at(1) * 100).toFixed(0).padStart(3)}%  hit@3 ${(at(3) * 100).toFixed(0).padStart(3)}%  hit@10 ${(at(10) * 100).toFixed(0).padStart(3)}%  MRR ${mrr.toFixed(3)}`;
};

if (verbose) for (const r of rows) console.log(`${String(r.rank ?? "-").padStart(2)}  [${r.tag}]  ${r.q}`);
console.log(`all      ${summarize(rows)}`);
for (const tag of [...new Set(rows.map((r) => r.tag))])
  console.log(`${tag.padEnd(8)} ${summarize(rows.filter((r) => r.tag === tag))}`);
const miss = rows.filter((r) => !r.rank || r.rank > 3);
if (miss.length) {
  console.log(`\n前 3 未命中 (${miss.length}):`);
  for (const r of miss) console.log(`  #${r.rank ?? "-"}  ${r.q}\n       top1: ${r.top.slice(0, 110)}`);
}
