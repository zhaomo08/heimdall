import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { identifierTerms } from "../bin/lib/query-expansion.mjs";
import { openStore, queryTokens } from "../bin/lib/kb-store.mjs";

test("中英文紧邻时保留原标识符，生成的术语去重、有界，可禁用", t => {
  assert.deepEqual(queryTokens("读取Redis连接池"), ["读取", "redis", "连接", "接池"]);
  assert.deepEqual(identifierTerms("getUserProfile"), []);
  const terms = identifierTerms("创建Redis连接池，获取用户资料，读取会话并更新缓存键，重试超时");
  assert.ok(terms.includes("redisconnectionpool"));
  assert.equal(terms.length, new Set(terms).size);
  assert.ok(terms.length <= 20);
  const old = process.env.KB_QUERY_EXPANSION;
  t.after(() => {
    if (old === undefined) delete process.env.KB_QUERY_EXPANSION;
    else process.env.KB_QUERY_EXPANSION = old;
  });
  process.env.KB_QUERY_EXPANSION = "0";
  assert.deepEqual(identifierTerms("获取用户资料"), []);
});

test("FTS5 识别复合标识符及其后缀，保持作用域并优先混合查询里的英文限定词", t => {
  const store = openStore(":memory:");
  t.after(() => store.db.close());
  for (const [title, text] of [
    ["/one/a.ts", "const a = new RedisConnectionPoolFactory()"],
    ["/two/b.py", "def create_connection_pool(): pass"],
    ["/one/c.ts", "async function fetchUserProfileById() {}"],
    ["/one/d.py", "def get_user_info_by_id(): pass"],
    ["/one/e.ts", "const unrelated = new Redis()"],
    ["/one/f.ts", "const limit = requestTimeoutMs"],
  ]) store.insert({ title, text });
  const titles = (q, scope) => store.search(q, 8, scope).map(r => r.title);
  assert.equal(titles("Redis连接池")[0], "/one/a.ts");
  assert.deepEqual(titles("创建连接池", "/two/"), ["/two/b.py"]);
  assert.deepEqual(titles("获取用户资料").sort(), ["/one/c.ts", "/one/d.py"]);
  assert.deepEqual(titles("请求超时"), ["/one/f.ts"]);
  assert.deepEqual(titles("fetchUserProfileById"), ["/one/c.ts"]);
  assert.deepEqual(titles("fetchUser"), []);
});

test("主索引、工作区和 context 只用原词核验，扩展片段以当前磁盘为准", t => {
  const repo = join(import.meta.dirname, "..");
  const home = mkdtempSync(join(tmpdir(), "heim-zh-"));
  const project = mkdtempSync(join(repo, "fixture-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  const env = { ...process.env, HOME: home, GRAFT_DB: join(home, ".graft/graft.db"),
    HEIMDALL_BACKEND: "sqlite", GRAFT: join(repo, "bin/graft-lite.mjs"), HEIMDALL_VECTOR: "0" };
  mkdirSync(join(home, ".heimdall"));
  writeFileSync(join(home, ".heimdall/config.json"), JSON.stringify({ backend: "sqlite", roots: { [project]: "file" } }));
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", ["-C", project, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-qm", "initial"]);
  const file = join(project, "service.ts");
  writeFileSync(file, "// service\nexport function fetchUserProfileById() {}");
  const store = openStore(env.GRAFT_DB);
  store.insert({ title: file, body: file, text: "export function fetchUserProfileById() {}" });
  store.db.close();
  const run = (cmd, q, args = [], extra = {}) => JSON.parse(execFileSync(process.execPath,
    [join(repo, "bin/heimdall.js"), cmd, q, ...args], { cwd: project, encoding: "utf8", env: { ...env, ...extra } })).results;
  const q = "获取用户资料";
  for (const mode of [["--json"], ["--workspace", "--json"]]) {
    const [hit] = run("search", q, mode);
    assert.equal(hit.path, file);
    assert.equal(hit.verdict, "WEAK");
    assert.equal(hit.contentCoverage, 0);
    assert.match(hit.snippet, /fetchUserProfileById/);
    assert.deepEqual(run("search", q, mode, { KB_QUERY_EXPANSION: "0" }), []);
  }
  assert.deepEqual(run("context", q), []);
  assert.equal(run("context", "fetchUserProfileById")[0].path, file);
  writeFileSync(file, "export function unrelated() {}");
  const [changed] = run("search", q, ["--json"]);
  assert.equal(changed.snippet, null);
  assert.equal(changed.verdict, "WEAK");
});
