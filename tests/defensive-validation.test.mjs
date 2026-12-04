import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { Journal } from "../bin/lib/journal.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("未知 daemon 参数返回 2，且不创建锁和数据库", () => {
  const home = mkdtempSync(join(tmpdir(), "heimdall-unknown-"));
  try {
    for (const entry of ["heimdall.js", "heimdall-reconciler.mjs"]) {
      for (const flag of ["--bogus-typo", "--dry-runn"]) {
        const args = entry === "heimdall.js" ? ["daemon", flag] : [flag];
        const r = spawnSync(process.execPath, [join(root, "bin", entry), ...args], {
          env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 10000,
        });
        assert.equal(r.status, 2, r.stderr);
        assert.ok(r.stderr.includes(`unknown option: ${flag}`));
        assert.equal(r.stdout, "");
        assert.deepEqual(readdirSync(home), [], "参数错误必须在访问运行时状态前返回");
      }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("缺失或 null node_id 回滚整个事务，保留事实历史与原有节点", () => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-node-id-"));
  const journal = new Journal(join(dir, "journal.db"));
  try {
    const path = join(dir, "facts.jsonl");
    const commit = (nodes) => journal.commit({
      path, startGeneration: journal.generation(path), hash: "h", size: 1,
      mtimeMs: 1, depth: "file", state: "present", nodes, edges: [], pending: [],
    });
    const original = { node_id: "original", kind: "fact", fact_title: "原事实", fact_body: "保留正文" };
    assert.equal(commit([original]), true);
    const before = journal.ownedNodes(path);
    for (const invalid of [{ kind: "fact" }, { node_id: null, kind: "fact" }]) {
      assert.throws(() => commit([{ node_id: "valid-first", kind: "fact" }, invalid]), {
        name: "TypeError", message: /journal.commit: node is missing node_id/,
      });
      assert.deepEqual(journal.ownedNodes(path), before);
      assert.deepEqual(journal.factHistory(path), [], "失败事务不可留下虚假历史");
    }
    assert.equal(commit([{ node_id: "replacement", kind: "fact" }]), true);
    assert.equal(journal.factHistory(path)[0].node_id, "original");
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("SQLite CLI 写入后可检索回读，正文完整", () => {
  const home = mkdtempSync(join(tmpdir(), "heimdall-roundtrip-"));
  const env = { ...process.env, HOME: home, HEIMDALL_BACKEND: "sqlite",
    GRAFT_DB: join(home, "search.db"), GRAFT: join(root, "bin", "graft-lite.mjs") };
  const run = (entry, args) => {
    const r = spawnSync(process.execPath, [join(root, "bin", entry), ...args], {
      env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  try {
    const title = "defensivevalidationroundtrip";
    const body = "防御校验写入回读正文";
    const id = run("heimdall.js", ["insert", "--title", title, "--body", body]).trim();
    assert.match(id, /^[0-9a-f]{16,}$/);
    assert.match(run("heimdall.js", ["search", title]), /defensivevalidationroundtrip/);
    const stored = JSON.parse(run("graft-lite.mjs", ["get", id])).result;
    assert.equal(stored.title, title);
    assert.equal(stored.body, body);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
