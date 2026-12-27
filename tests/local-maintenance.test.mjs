import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(repo, "bin", "heimdall.js");
test("运行中的 daemon 备份两库，恢复后检索笔记并检测源文件漂移", async t => {
  const home = mkdtempSync(join(repo, "heim-maint-"));
  const project = mkdtempSync(join(home, "fixture-"));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const env = {...process.env, HOME: home, HEIMDALL_BACKEND: "sqlite", GRAFT: join(repo,"bin/graft-lite.mjs")};
  delete env.GRAFT_DB;
  const run = (args, options = {}) => execFileSync(process.execPath, [cli, ...args], {env, encoding:"utf8", ...options}).trim();
  mkdirSync(join(home, ".heimdall"));
  writeFileSync(join(home, ".heimdall/config.json"), JSON.stringify({backend:"sqlite", roots:{[project]:"file"}}));
  const file = join(project, "readme.md");
  writeFileSync(file, "index source heliotrope");
  run(["daemon", "--once", "--scan"]);
  run(["insert", "--title", "orionmemo", "--body", "independent note"]);
  const daemon = spawn(process.execPath, [cli, "daemon", "--interval", "50"], {env, stdio:"ignore"});
  const stopped = once(daemon,"exit");
  try {
    for (let i=0;i<100 && !existsSync(join(home,".heimdall/reconciler.lock"));i++) await delay(50);
    assert.ok(existsSync(join(home,".heimdall/reconciler.lock")));
    const snapshot = run(["backup"], {timeout:15000});
    const restored = join(home,"restored");
    run(["restore",snapshot,restored]);
    const restoredEnv = {...env, HOME:restored};
    // Linux 只核验 HOME 内的源文件。检索指向恢复出的索引，doctor 仍从新 HOME 验证两库。
    const restoredDb = join(restored, ".graft", "graft.db");
    assert.ok(existsSync(restoredDb));
    const search = q => JSON.parse(run(["search",q,"--json"], {env:{...env, GRAFT_DB:restoredDb}})).results;
    assert.equal(search("orionmemo")[0].verdict, "NOPATH");
    assert.equal(search("heliotrope")[0].path, file);
    assert.notEqual(spawnSync(process.execPath,[cli,"restore",snapshot,restored],{env}).status,0);
    rmSync(file);
    const check = spawnSync(process.execPath,[cli,"doctor"],{env:restoredEnv,encoding:"utf8"});
    assert.equal(check.status,1);
    assert.match(check.stdout,/DRIFT missing/);
  } finally { daemon.kill("SIGTERM"); await stopped; }
});

test("工作区使用当前 checkout 的未跟踪文件，忽略凭证与 gitignore", t => {
  const project = mkdtempSync(join(repo, "workspace-"));
  t.after(() => rmSync(project,{recursive:true,force:true}));
  execFileSync("git",["init","-q",project]);
  execFileSync("git",["-C",project,"-c","user.name=Test","-c","user.email=test@localhost","commit","--allow-empty","-qm","initial"]);
  for (const name of ["source.md", ".env", "ignored.txt"]) writeFileSync(join(project,name),"nebula quartz");
  writeFileSync(join(project,".gitignore"),"ignored.txt\n");
  const out = execFileSync(process.execPath,[cli,"search","nebula quartz","--workspace","--json"],{cwd:project,encoding:"utf8"});
  assert.deepEqual(JSON.parse(out).results.map(r=>r.path),[join(project,"source.md")]);
});

test("linked worktree 优先当前内容，保留跨库命中并忽略主仓库的旧文件", t => {
  const base = mkdtempSync(join(repo, "checkouts-"));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const primary = join(base,"primary");
  const current = join(base,"current");
  const other = join(base,"other");
  const home = base;
  const git = (...args) => execFileSync("git",args,{stdio:"ignore"});
  git("init","-q",primary);
  writeFileSync(join(primary,"old.md"),"uniquephoton");
  git("-C",primary,"add",".");
  git("-C",primary,"-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","base");
  git("-C",primary,"worktree","add","--detach",current);
  rmSync(join(current,"old.md"));
  writeFileSync(join(current,"new.md"),"uniquephoton");
  mkdirSync(other);
  writeFileSync(join(other,"cross.md"),"uniquephoton");
  mkdirSync(join(home,".heimdall"),{recursive:true});
  writeFileSync(join(home,".heimdall/config.json"),JSON.stringify({backend:"sqlite", roots:{[primary]:"file",[other]:"file"}}));
  const env = {...process.env,HOME:home,HEIMDALL_BACKEND:"sqlite",GRAFT_DB:join(home,"index.db"),GRAFT:join(repo,"bin/graft-lite.mjs")};
  const run = (...args) => execFileSync(process.execPath,[cli,...args],{env,cwd:current,encoding:"utf8"});
  run("daemon","--once","--scan");
  const report = JSON.parse(run("search","uniquephoton","--json"));
  assert.deepEqual(report.results.map(hit=>hit.path),[join(current,"new.md"),join(other,"cross.md")]);
  assert.ok(report.results.every(hit=>hit.snippet.includes("uniquephoton")));
  const context = JSON.parse(run("context","uniquephoton"));
  assert.match(context.repositoryId,/^[0-9a-f]{16}$/);
  assert.deepEqual(context.results.map(hit=>hit.path),report.results.map(hit=>hit.path));
  assert.ok(context.results.every(hit=>hit.verdict==="STRONG" && !("snippet" in hit)));
  const compact = JSON.parse(run("context", "uniquephoton", "--relative"));
  assert.deepEqual(compact, { ...context, results: [
    { ...context.results[0], path: "./new.md" }, context.results[1],
  ] });
  mkdirSync(join(current, "child"));
  const nested = JSON.parse(execFileSync(process.execPath,[cli,"context","uniquephoton","--relative"],
    {env,cwd:join(current,"child"),encoding:"utf8"}));
  assert.deepEqual(nested, context, "不能用上级目录或其他仓库缩写");
  const main = JSON.parse(execFileSync(process.execPath,[cli,"context","uniquephoton"],{env,cwd:primary,encoding:"utf8"}));
  assert.equal(main.repositoryId,context.repositoryId);
  assert.ok(main.results.some(hit=>hit.path===join(primary,"old.md")));
  writeFileSync(join(current,"README.md"),"uniquephoton alpha");
  writeFileSync(join(other,"cross.md"),"uniquephoton alpha beta gamma");
  const ordered = JSON.parse(run("search","uniquephoton alpha beta gamma","--json"));
  assert.deepEqual(ordered.results.slice(0,2).map(hit=>hit.path), [join(other,"cross.md"),join(current,"README.md")]);
});

test("编辑事件仅提示范围内的目标，忽略响应、正文、凭证和软链", async t => {
  const { readFileSync, symlinkSync } = await import("node:fs");
  const home = mkdtempSync(join(repo, "edit-fixture-"));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const root = join(home, "src");
  mkdirSync(root);
  mkdirSync(join(home, ".heimdall"));
  symlinkSync(home, join(root,"link"));
  writeFileSync(join(home, ".heimdall/config.json"), JSON.stringify({roots:{[root]:"file"}}));
  const send = (tool_name, tool_input) => execFileSync(process.execPath,[cli,"hint","--stdin"],{
    env: {...process.env,HOME:home}, stdio:["pipe","pipe","pipe"],
    input: JSON.stringify({cwd:root,tool_name,tool_input,tool_response:{path:join(root,"false.md")}})
  });
  send("apply_patch",{command:"*** Update File: a.js\n*** Move to: new file.js\n+*** Add File: false.js\n*** Delete File: deleted.js"});
  send("Write",{file_path:"added.md",content:join(root,"false.md")});
  send("edit_file",{path:"added.py"});
  for (const path of ["../other.txt","link/elsewhere.md",".env","./"]) send("Edit",{file_path:path});
  const rows = readFileSync(join(home,".heimdall/hints.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line).path);
  assert.deepEqual(rows,["a.js","new file.js","deleted.js","added.md","added.py"].map(f=>join(root,f)));
});
