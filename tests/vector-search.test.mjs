import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../bin/lib/kb-store.mjs";
import { buildVectors, fuseRanks, vectorRetrieve } from "../bin/lib/vector-search.mjs";

test("融合按路径去重并保留符号位置", () => {
  const hit = { title: "parse — /src/foo.ts:14", keywords:["symbol"] };
  const a = {title:"/src/foo.ts"}, b = {title:"/src/bar.ts"};
  const result = fuseRanks([b,hit,a],[a],3);
  assert.deepEqual(result.map(row=>row.title),[hit.title,b.title]);
});

test("向量索引复用、过期保护、失败回滚、作用域、删除", async t => {
  const home = mkdtempSync(join(import.meta.dirname, "vector-"));
  t.after(()=>rmSync(home, {recursive:true,force:true}));
  const root = join(home,"project");
  mkdirSync(root);
  const opts = { index:join(home,"index.db"),cache:join(home,"cache.db"),
    config:{roots:{[root]:"file"}}, embedder:async()=>async()=>[[1,0]] };
  const store = openStore(opts.index);
  t.after(()=>store.db.close());
  const path = join(root,"candidate.ts");
  for (const title of [path, join(root,".env"), join(root,"binary.ts"), join(home,"outside.ts")]) {
    writeFileSync(title, title.endsWith("binary.ts") ? "\0" : "example");
    store.insert({title,keywords:["heimdall","file"]});
  }
  const search = (scope="")=>vectorRetrieve(store,"similar",[],3,scope,opts);
  await assert.rejects(buildVectors(home,opts),/受监听/);
  assert.deepEqual(await buildVectors(root,opts),{updated:1,reused:0,total:1});
  assert.deepEqual(await buildVectors(root,opts),{updated:0,reused:1,total:1});
  assert.equal((await search())[0].title,path);
  assert.deepEqual(await search("other"),[]);
  writeFileSync(path,"changed");
  assert.deepEqual(await search(),[]);
  await assert.rejects(buildVectors(root,{...opts,embedder:async()=>{throw Error("offline")}}),/offline/);
  writeFileSync(path,"example");
  assert.equal((await search())[0].title,path);
  writeFileSync(path,"changed");
  assert.equal((await buildVectors(root,opts)).updated,1);
  rmSync(path);
  assert.deepEqual(await search(),[]);
  assert.equal((await buildVectors(root,opts)).total,0);
});
