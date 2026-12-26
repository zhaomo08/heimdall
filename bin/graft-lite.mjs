#!/usr/bin/env node
// graft-lite — graft 协议兼容的 CLI，存储层见 lib/kb-store.mjs。
// 替代 NanoNets/Graft：不用编译 C++、不用下 gguf 模型、不用 daemon。
// 显式开启向量模式后按文件排名融合，缓存缺失时仍可词法检索。
import { openStore } from "./lib/kb-store.mjs";
import { identifierTerms } from "./lib/query-expansion.mjs";

const store = openStore();
const out = (o) => console.log(JSON.stringify(o, null, 2)); // 空格格式匹配 kb-search.sh 的 '"status": 0' 检查

const [cmd, ...argv] = process.argv.slice(2);
const flag = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));

switch (cmd) {
  case "insert":
    console.log(store.insert({
      title: flag("--title", ""),
      body: flag("--body", ""),
      keywords: argv.reduce((a, x, i) => (x === "--keyword" && argv[i + 1] ? [...a, argv[i + 1]] : a), []),
    }));
    break;
  case "delete":
    out({ status: 0, result: { deleted: store.remove(positional[0]) } });
    break;
  case "get":
    out({ status: 0, result: store.get(positional[0]) ?? {} });
    break;
  case "retrieve": {
    const limit = Number(flag("--top-k", 12));
    const scope = flag("--scope", "");
    let results = store.search(positional[0], limit, scope);
    const functions = process.env.HEIMDALL_VECTOR === "functions";
    if (functions || process.env.HEIMDALL_VECTOR === "1") {
      try {
        const { vectorRetrieve } = await import("./lib/vector-search.mjs");
        results = await vectorRetrieve(store, positional[0], results, limit, scope, { functions });
      } catch (error) {
        if (process.env.HEIMDALL_VECTOR_STRICT === "1") throw error;
        console.error("向量召回不可用，保留词法结果", error.message);
      }
    }
    const aliases = identifierTerms(positional[0]);
    out({ status: 0, result: { results, ...(aliases.length ? { aliases } : {}) } });
    break;
  }
  case "explore": {
    // 图游走的轻量替代：拿 top 命中的 keywords 再召回一轮，作为"相关的既往工作"。
    const beam = Number(flag("--beam", 6));
    const seed = store.search(positional[0], 3);
    const seen = new Set(seed.map((r) => r.id_hex));
    const related = seed.flatMap((s) => s.keywords || [])
      .filter((k) => !["heimdall", "file", "symbol", "fact"].includes(k));
    out({ status: 0, result: { results: related.length
      ? store.search(related.join(" "), beam * 3).filter((r) => !seen.has(r.id_hex)).slice(0, beam)
      : [] } });
    break;
  }
  case "query": {
    const hit = store.search(positional[0], 1)[0];
    out({ status: 0, result: hit ? { hit, ...hit } : { hit: null } });
    break;
  }
  case "stats":
    out({ status: 0, result: store.stats() });
    break;
  default:
    console.error(`graft-lite: unknown command ${cmd}\n  insert|delete|get|retrieve|explore|query|stats`);
    process.exit(2);
}
