// graft-lite 契约自检：调用方（heimdall + kb-search.sh + kb_search_verify.py）
// 依赖的每个子命令和输出形状。跑法：node --test tests/graft-lite.test.mjs
import { test } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "graft-lite.mjs");
const dir = mkdtempSync(join(tmpdir(), "graft-lite-"));
const g = (...a) => execFileSync(BIN, a, { encoding: "utf8", env: { ...process.env, GRAFT_DB: join(dir, "t.db") } });
const j = (...a) => JSON.parse(g(...a));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

test("insert 返回 16+ 位 hex id（调用方按正则解析）", () => {
  const id = g("insert", "--title", "hello", "--body", "world").trim();
  assert.match(id, /^[0-9a-f]{16,}$/);
});

test("英文检索 + get 取回原文", () => {
  const id = g("insert", "--title", "Caddy reverse proxy", "--body", "cloudflare tunnel deploy notes", "--keyword", "caddy").trim();
  const hit = j("retrieve", "cloudflare tunnel", "--top-k", "5").result.results.find((r) => r.id_hex === id);
  assert.ok(hit, "应命中");
  assert.ok(hit.score > 0, "score 必须正数、越大越好（verify 脚本按 -score 降序排）");
  assert.equal(j("get", id).result.title, "Caddy reverse proxy");
});

test("中文检索：CJK 必须切 bigram，否则整串只算一个词", () => {
  g("insert", "--title", "部署笔记", "--body", "反向代理配合内网穿透暴露本地服务");
  assert.ok(j("retrieve", "内网穿透", "--top-k", "5").result.results.length > 0, "中文子串应召回");
});

test("FTS5 特殊字符不得引发语法错误", () => {
  for (const q of ['a-b:c/d.e', '"quoted"', 'NEAR(x y)', '*', ''])
    assert.doesNotThrow(() => j("retrieve", q, "--top-k", "3"), `query: ${q}`);
});

test("delete 幂等：删不存在的 id 也算成功（期望状态是「不在」）", () => {
  const id = g("insert", "--title", "tmp", "--body", "tmp").trim();
  assert.equal(j("delete", id).result.deleted, true);
  assert.equal(j("delete", id).result.deleted, false);
  assert.deepEqual(j("get", id).result, {});
});

test("stats 带 kb-rebuild.sh 需要的字段", () => {
  const r = j("stats").result;
  for (const k of ["n_nodes", "n_edges", "n_keywords"]) assert.equal(typeof r[k], "number", k);
});

test("query 输出含 hit 字段（kb-health.sh grep 它）", () => {
  assert.match(g("query", "caddy"), /"hit"/);
});

test("retrieve 输出含 '\"status\": 0'（kb-search.sh 按字面 grep）", () => {
  assert.ok(g("retrieve", "caddy", "--top-k", "3").includes('"status": 0'));
});
