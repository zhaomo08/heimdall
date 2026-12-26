// 本地二开的三处补丁，各留一个会红的检查。
import { test } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { skipPath } from "../bin/lib/reconcile.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HOME = "/Users/nobody";
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);

test("凭证文件绝不入索引（索引库存明文，泄漏即等于把 key 打进 agent 上下文）", () => {
  for (const f of [".env", ".env.local", ".env.production", ".netrc", ".npmrc",
                   "certs/server.pem", "a.key", "id_ed25519", "keys/app.p12",
                   "secrets.yaml", "credentials.json", "service-account-x.json"])
    assert.equal(skipPath(`${HOME}/w/${f}`, HOME), true, f);
});

test("正常源码不受凭证规则误伤", () => {
  for (const f of ["src/env.ts", "keyboard.js", "README.md", "lib/secretsanta.py", "app/keys.tsx"])
    assert.equal(skipPath(`${HOME}/w/${f}`, HOME), false, f);
});

test("构建产物与锁文件被挡掉", () => {
  for (const f of [".idea/x.iml", "target/A.class", "package-lock.json", ".next/build.js", "coverage/lcov.info",
                   ".ruff_cache/0.5/123", ".pytest_cache/v/x", ".mypy_cache/3.12/a.json", "redis/appendonlydir/a.aof"])
    assert.equal(skipPath(`${HOME}/w/${f}`, HOME), true, f);
});

test("运行时高频变动文件（锁/数据库/日志）被挡掉，同名源码不误伤", () => {
  for (const f of ["p/.project.json.lock", "p/.arcreel.db", "p/.arcreel.db-wal", "p/x.db-shm",
                   "p/a.sqlite3", "p/a.sqlite-journal", "logs/app.log", "logs/cloudflared.err.log"])
    assert.equal(skipPath(`${HOME}/w/${f}`, HOME), true, f);
  for (const f of ["src/lock.py", "src/db.ts", "src/log.go", "src/blog.md", "docs/dbconfig.md"])
    assert.equal(skipPath(`${HOME}/w/${f}`, HOME), false, f);
});

test("exclude 前缀（三方 clone）生效", () => {
  const cfg = { exclude: ["~/w/vendorlib"] };
  assert.equal(skipPath(`${HOME}/w/vendorlib/a.py`, HOME, cfg), true);
  assert.equal(skipPath(`${HOME}/w/mycode/a.py`, HOME, cfg), false);
});

test("symbol 锚点 path:line 必须剥掉行号，否则正确节点会被误判 STALE 删除", () => {
  const self = join(HERE, "local-patches.test.mjs");
  const got = execFileSync("python3", ["-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("v", "${join(HERE, "..", "bin", "kb_search_verify.py")}")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([m.extract_paths("f defined at ${self}:31"),
                  m.extract_paths("f defined at ${REPO}/gone/x.py:9")]))`], { encoding: "utf8", env: { ...process.env, HOME: REPO } });
  const [alive, dead] = JSON.parse(got);
  assert.deepEqual(alive, [self], "存在的文件应剥掉 :31");
  assert.deepEqual(dead, [`${REPO}/gone/x.py:9`], "真不存在的路径应原样上报，交给 STALE 处理");
});

test("信任判定层必须认中文，否则纯中文查询一律 WEAK（STRONG/WEAK 信号作废）", () => {
  const out = execFileSync("python3", ["-c", `
import importlib.util, json
spec = importlib.util.spec_from_file_location("v", "${join(HERE, "..", "bin", "kb_search_verify.py")}")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps({"cn": sorted(m.toks("玄鸟熔断 阈值")), "en": sorted(m.toks("redis connection pool"))}, ensure_ascii=False))`],
    { encoding: "utf8" });
  const { cn, en } = JSON.parse(out);
  assert.deepEqual(cn, ["熔断", "玄鸟", "阈值", "鸟熔"], "中文应切成 bigram");
  assert.deepEqual(en, ["connection", "pool", "redis"], "英文分词不受影响");
});

test("backend 解析优先级：env > config > graft", async () => {
  const { resolveBackend } = await import("../bin/lib/backend.mjs");
  assert.equal(resolveBackend({ HEIMDALL_BACKEND: "sqlite" }, {}), "sqlite", "env 最高");
  assert.equal(resolveBackend({}, { backend: "sqlite" }), "sqlite", "其次 config");
  assert.equal(resolveBackend({}, {}), "graft", "都没有则回落上游默认");
  assert.equal(resolveBackend({ HEIMDALL_BACKEND: "graft" }, { backend: "sqlite" }), "graft", "env 覆盖 config");
});

test("sqlite 后端的 insert 必须真进检索索引（上游 0.6 改成只发一个假路径的 hint）", () => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-ins-"));
  const env = { ...process.env, GRAFT_DB: join(dir, "t.db"), HEIMDALL_BACKEND: "sqlite" };
  const cli = join(HERE, "..", "bin", "heimdall.js");
  const id = execFileSync("node", [cli, "insert", "--title", "青冥调度器超时",
    "--body", "青冥调度器的任务超时定在 137 秒。", "--keywords", "sched"],
    { encoding: "utf8", env }).trim();
  assert.match(id, /^[0-9a-f]{16,}$/, "应返回真实节点 id，而不是静默丢进 hint 队列");

  const graft = join(HERE, "..", "bin", "graft-lite.mjs");
  const hits = JSON.parse(execFileSync("node", [graft, "retrieve", "青冥调度器 超时", "--top-k", "3"],
    { encoding: "utf8", env })).result.results;
  assert.ok(hits.some((h) => h.id_hex === id), "写入的条目必须能被检索到");
  rmSync(dir, { recursive: true, force: true });
});

test("规则后加：已入索引的锁文件被 audit 撤出，之后不再反复判漂移", async () => {
  const { Journal } = await import("../bin/lib/journal.mjs");
  const { MemorySink } = await import("../bin/lib/sink.mjs");
  const { audit, drain } = await import("../bin/lib/reconcile.mjs");
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "heimdall-churn-"));
  const journal = new Journal(join(dir, "journal.db"));
  const ctx = { journal, sink: new MemorySink(), config: { depth: "max" }, cap: { max: "file" } };
  try {
    const p = join(dir, ".project.json.lock");
    writeFileSync(p, "x");
    // 模拟规则加上之前就索引进来的行
    journal.commit({ path: p, startGeneration: journal.generation(p), hash: "h", size: 1, mtimeMs: 1,
      depth: "file", capMax: "file", state: "present", nodes: [], edges: [], pending: [] });
    assert.deepEqual(audit(ctx).map((d) => d.why), ["denied"]);
    drain(ctx);
    assert.equal(journal.getPath(p).state, "absent");
    writeFileSync(p, "y"); // 文件还在、还在变
    assert.deepEqual(audit(ctx), [], "撤掉后不应再被判 reappeared / mtime");
  } finally {
    journal.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("config.exclude 后加：已入索引的文件同样被 audit 撤出", async () => {
  const { Journal } = await import("../bin/lib/journal.mjs");
  const { MemorySink } = await import("../bin/lib/sink.mjs");
  const { audit, drain } = await import("../bin/lib/reconcile.mjs");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "heimdall-excl-"));
  const journal = new Journal(join(dir, "journal.db"));
  const ctx = { journal, sink: new MemorySink(), config: { depth: "max" }, cap: { max: "file" } };
  try {
    mkdirSync(join(dir, "eval"));
    const p = join(dir, "eval", "q.json");
    writeFileSync(p, "{}");
    journal.enqueue(p, "t"); drain(ctx);
    assert.equal(journal.getPath(p).state, "present");
    ctx.config = { ...ctx.config, exclude: [join(dir, "eval")] };
    assert.deepEqual(audit(ctx).map((d) => d.why), ["denied"]);
    drain(ctx);
    assert.equal(journal.getPath(p).state, "absent");
    assert.deepEqual(audit(ctx), []);
  } finally {
    journal.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite 检索输出：单分数、路径不重复，且不再逐条 spawn graft get", async () => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, existsSync, chmodSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "heimdall-fmt-"));
  try {
    const f = join(REPO, "bin", "lib", "lock.mjs");
    const marker = join(dir, "spawned");
    const fake = join(dir, "graft");
    writeFileSync(fake, `#!/bin/sh\ntouch ${marker}\necho '{}'\n`); chmodSync(fake, 0o755);
    const res = { status: 0, result: { results: [
      { id_hex: "a".repeat(32), title: f, body: f, score: 9 },
      { id_hex: "b".repeat(32), title: `Lock() — ${f}:12`, body: `Lock() defined at ${f}`, score: 8 },
    ] } };
    const out = execFileSync("python3", [join(REPO, "bin", "kb_search_verify.py"), JSON.stringify(res), "top", "", "5", "lock pid"],
      { encoding: "utf8", env: { ...process.env, HOME: REPO, GRAFT: fake } });
    assert.ok(!existsSync(marker), "retrieve 已带 body 时不应再调 graft get");
    assert.doesNotMatch(out, /cov\d/);
    const line = out.split("\n").find((l) => l.includes(f));
    assert.equal(line.split(f).length - 1, 1, `路径只出现一次: ${line}`);
    assert.match(line, /\[(STRONG|WEAK)\s*\]\s+\d+%/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("版本取自 CLI 所在仓库，与调用目录无关", () => {
  const cli = join(REPO, "bin/heimdall.js");
  const info = JSON.parse(execFileSync(process.execPath, [cli, "version", "--json"], {
    cwd: tmpdir(), encoding: "utf8", env: { ...process.env, GIT_DIR: "/no/repo" }
  }));
  assert.equal(info.root, REPO);
  assert.match(info.version, /^\d+\.\d+\.\d+/);
  const rev = execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal(info.commit, rev);
});
