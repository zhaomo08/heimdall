import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Lock } from "./lock.mjs";
import { lockPath } from "./depth.mjs";

const requests = () => join(dirname(lockPath()), "backup-requests");
function snapshot(args) {
  const r = spawnSync("python3", [fileURLToPath(new URL("./sqlite-snapshot.py", import.meta.url)), ...args], {encoding: "utf8"});
  if (r.status !== 0) throw Error(r.error?.message || r.stderr.trim() || "快照失败");
  return r.stdout.trim();
}

export function serveBackupRequests() {
  if (!existsSync(requests())) return;
  const pending = readdirSync(requests()).filter(name => /^[a-f0-9-]{36}\.request$/.test(name));
  if (!pending.length) return;
  let reply;
  try { reply = { path: snapshot(["backup"]) }; }
  catch (err) { reply = { error: err.message }; }
  for (const name of pending) {
    const file = join(requests(), name);
    if (!existsSync(file)) continue;
    writeFileSync(file + ".tmp", JSON.stringify(reply), {mode: 0o600});
    renameSync(file + ".tmp", file + ".done");
    rmSync(file, {force: true});
  }
}

export async function runSnapshot(cmd, args) {
  if (cmd === "restore") { console.log(snapshot([cmd, ...args])); return 0; }
  if (args.length) throw Error("用法：heimdall backup");
  const path = await Lock.withLock(lockPath(), () => snapshot(["backup"]));
  if (path) { console.log(path); return 0; }
  mkdirSync(requests(), {recursive: true, mode: 0o700});
  const file = join(requests(), randomUUID() + ".request");
  writeFileSync(file, "", {flag: "wx", mode: 0o600});
  try {
    for (let i = 0; i < 240; i++) {
      await delay(500);
      if (!existsSync(file + ".done")) continue;
      const reply = JSON.parse(readFileSync(file + ".done", "utf8"));
      if (reply.error) throw Error(reply.error);
      console.log(reply.path);
      return 0;
    }
    throw Error("未收到备份回执，请检查 daemon 的版本、日志和备份目录");
  } finally {
    rmSync(file, {force: true});
    rmSync(file + ".done", {force: true});
  }
}
