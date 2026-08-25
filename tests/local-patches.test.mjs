// 本地二开的三处补丁，各留一个会红的检查。
import { test } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { skipPath } from "../bin/lib/reconcile.mjs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HOME = "/Users/nobody";
const HERE = dirname(fileURLToPath(import.meta.url));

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
  for (const f of [".idea/x.iml", "target/A.class", "package-lock.json", ".next/build.js", "coverage/lcov.info"])
    assert.equal(skipPath(`${HOME}/w/${f}`, HOME), true, f);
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
                  m.extract_paths("f defined at ${HOME}/gone/x.py:9")]))`], { encoding: "utf8" });
  const [alive, dead] = JSON.parse(got);
  assert.deepEqual(alive, [self], "存在的文件应剥掉 :31");
  assert.deepEqual(dead, [`${HOME}/gone/x.py:9`], "真不存在的路径应原样上报，交给 STALE 处理");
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
