import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../bin/lib/kb-store.mjs";
import { parseFunctions } from "../bin/lib/function-vectors.mjs";
import { buildVectors, vectorRetrieve } from "../bin/lib/vector-search.mjs";
import { pythonWithTreeSitter } from "../bin/lib/depth.mjs";
import { Lock } from "../bin/lib/lock.mjs";

const python = pythonWithTreeSitter();
function supports(t, languages) {
  try {
    if (python) {
      execFileSync(python, ["-I", "-c", "import " + languages.map(s => "tree_sitter_" + s).join(",")], { stdio:"ignore" });
      return true;
    }
  } catch {}
  t.skip("本机缺少 Tree-sitter 语言包 " + languages.join(","));
  return false;
}

test("按语法树提取方法、箭头函数和嵌套函数，使用原始 UTF-8 字节范围", t => {
  if (!supports(t, ["javascript", "typescript", "python", "java"])) return;
  const files = [
    ["a.mjs", "// 中文\nconst foo = () => 1; function bar() { function inner() {} }"],
    ["b.ts", "class A { read(n:number) { return n; } }"],
    ["c.py", "def outer():\n  def inner(): return 2\n  return inner()"],
    ["d.java", "class D { int count() {return 2;} }"],
    ["e.sql", "SELECT 1"],
  ].map(([path,text]) => ({path,bytes:Buffer.from(text)}));
  const parts = parseFunctions(files, python);
  assert.deepEqual(parts.map(group => group?.map(p=>p.symbol) ?? null),
    [["foo","bar","inner"],["read"],["outer","inner"],["count"],null]);
  const {start,end,line} = parts[0][0];
  assert.equal(files[0].bytes.toString("utf8",start,end), "foo = () => 1");
  assert.equal(line,2);
  assert.equal(parts[2][0].endLine,3);
});

function fixture(t) {
  const home = mkdtempSync(join(import.meta.dirname,"function-index-"));
  const root = join(home,"repo");
  mkdirSync(root);
  const path = join(root,"work.py");
  const store = openStore(join(home,"index.db"));
  t.after(() => { store.db.close(); rmSync(home,{recursive:true,force:true}); });
  const opts = { functions:true, index:join(home,"index.db"), cache:join(home,"func.db"),
    config:{roots:{[root]:"file"}}, embedder:async()=>async texts=>texts.map(s=>/fetch|查询/.test(s)?[1,0]:[0,1]) };
  const insert = (title,body) => {
    writeFileSync(title,body);
    store.insert({title,body:title,keywords:["file"]});
  };
  const search = (scope="", lexical=[]) => vectorRetrieve(store,"查询",lexical,3,scope,opts);
  const verify = (hit, query) => JSON.parse(execFileSync("python3",
    [join(import.meta.dirname,"../bin/kb_search_verify.py"),"-","test","","3",query,"json"],
    {env:{...process.env,HOME:home},encoding:"utf8",input:JSON.stringify({result:{results:[hit]}})})).results[0];
  return {home,root,path,store,opts,insert,search,verify};
}

test("长文件末尾的函数能定位，其他函数中的原词不能提升可信度，行号变化复用向量", async t => {
  if (!supports(t,["python"])) return;
  const {path,root,opts,insert,search,verify} = fixture(t);
  const text = "# " + "中文".repeat(900) + "\ndef other(): return 'unrelated'\ndef fetchUser(): return 'SAMPLE_BODY'\n";
  insert(path,text);
  const build = () => buildVectors(root,opts);
  assert.equal((await build()).encoded,2);
  const [hit] = await search();
  assert.equal(hit.anchor.symbol,"fetchUser");
  assert.equal(verify(hit,"unrelated").verdict,"WEAK");
  const check = verify(hit,"fetchUser");
  assert.equal(check.line,3);
  assert.equal(check.verdict,"STRONG");
  assert.equal(check.symbol,"fetchUser");
  assert.equal(verify(hit,"查询").verdict,"WEAK");
  assert.equal((await search("other")).length,0);
  assert.equal((await search("",[{title:path,keywords:["file"]}]))[0].anchor.symbol,"fetchUser");
  assert.equal((await build()).encoded,0);
  assert.ok(!readFileSync(opts.cache).includes("SAMPLE_BODY"));
  // 旧解析器可能把字节偏移写成行号。文件哈希相同也必须修复坐标。
  const cache = new DatabaseSync(opts.cache);
  try { cache.prepare("UPDATE functions SET line=?,endLine=? WHERE path=?").run(12345,12346,path); }
  finally { cache.close(); }
  assert.equal((await build()).encoded,0);
  const restored = (await search())[0].anchor;
  assert.deepEqual([restored.line,restored.endLine],[3,3]);
  writeFileSync(path,"\n"+text);
  assert.deepEqual(await search(),[]);
  assert.equal(verify(hit,"fetchUser").line,undefined);
  assert.equal((await build()).reusedVectors,2);
  assert.equal(verify((await search())[0],"fetchUser").line,4);
  writeFileSync(path,text.replace("unrelated","revised"));
  const changed=await build();
  assert.equal(changed.encoded,1);
  assert.equal(changed.reusedVectors,1);
  writeFileSync(path,"def other(): return 1\n");
  assert.equal((await build()).functions,1);
  assert.deepEqual(await search(),[]);
});

test("函数缓存锁、批次失败回滚、缺失缓存回退和软链清理", async t => {
  if (!supports(t,["python"])) return;
  const {home,root,path,opts,insert,search} = fixture(t);
  const lexical=[{title:"only lexical"}];
  assert.deepEqual(await search("", lexical),lexical);
  const body="def fetch(): return 1\n";
  insert(path,body);
  insert(join(root,"sql.sql"),"select 1");
  const status=await buildVectors(root,opts);
  assert.equal(status.unsupported,1);
  assert.equal(status.fileOnly,1);
  const lock=new Lock(opts.cache+".lock");
  assert.ok(lock.acquire());
  await assert.rejects(buildVectors(root,opts),/正在更新/);
  lock.release();
  writeFileSync(path,body+"def another(): return 2\n");
  await assert.rejects(buildVectors(root,{...opts,embedder:async()=>async()=>[]}),/批次不完整/);
  writeFileSync(path,body);
  assert.equal((await search())[0].anchor.symbol,"fetch");
  rmSync(path);
  const outside=join(home,"outside.py");
  writeFileSync(outside,body);
  symlinkSync(outside,path);
  assert.deepEqual(await search(),[]);
  assert.equal((await buildVectors(root,opts)).total,1);
  const db = new DatabaseSync(opts.cache,{readOnly:true});
  try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM functions WHERE path=?").get(path).n,0); }
  finally { db.close(); }
});

test("批量解析长 TypeScript 文件时保持函数名称、跨行范围和 UTF-8 偏移一致", t => {
  if (!supports(t, ["typescript"])) return;
  const source = Array.from({length:160}, (_,i) =>
    "// 中文注释\nexport function run" + i + "(x: string) {\n  return x;\n}\n").join("");
  const bytes = Buffer.from(source);
  const batch = Array.from({length:6}, (_,i) => ({path: "file" + i + ".ts", bytes}));
  for (const parts of parseFunctions(batch, python)) {
    assert.equal(parts.length,160);
    for (const [i,p] of parts.entries()) {
      assert.equal(p.line,4*i+2);
      assert.equal(p.endLine,4*i+4);
      assert.equal(p.symbol,"run"+i);
      assert.ok(bytes.toString("utf8",p.start,p.end).startsWith("function run"+i+"("));
    }
  }
});
