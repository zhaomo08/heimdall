// kb-store.mjs — 本地知识库存储层：node:sqlite + FTS5。
// graft-lite CLI 和 SqliteSink 共用这一份，进程内调用不走 IPC。
import { identifierTerms } from "./query-expansion.mjs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const dbPath = () => process.env.GRAFT_DB || join(homedir(), ".graft", "graft.db");

// unicode61 分词器把连续 CJK 当成一个词，"部署笔记" 搜 "部署" 搜不到。
// 切成 bigram（写入和查询两侧都切）即可，不用换 tokenizer 牺牲英文效果。
export const cjk = (s) => (s || "").replace(
  /[぀-ヿ一-鿿豈-﫿]{2,}/gu,
  (m) => Array.from({ length: m.length - 1 }, (_, i) => m.slice(i, i + 2)).join(" "));

const tokens = q => [...new Set(cjk(q).toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || [])];
export const queryTokens = q => tokens((q || "").replace(/\p{Script=Han}+/gu, " $& "));

export function lexicalQuery(q) {
  const original = queryTokens(q);
  const aliases = identifierTerms(q).filter(t => !original.includes(t));
  const prefixes = new Set(aliases.filter(t => t.includes("_")).flatMap(t => [t, t.replaceAll("_", "")]));
  return { original, aliases, prefixes };
}

// FTS5 MATCH 语法对 - : . / " 敏感；只取字母数字词并各自加引号，永远合法。
export const toMatch = (q) => {
  const t = queryTokens(q);
  return t.length ? t.map((x) => `"${x}"`).join(" OR ") : null;
};

export function retrievalPenalty(title, query) {
  if (/\/query-expansion\.mjs(?::\d+)?$/i.test(title) &&
      !/query[-_ ]?expansion|expandQuery|identifierTerms|术语表|查询扩展|同义词/i.test(query)) return 0.005;
  const factor = Number(process.env.KB_ARTIFACT_PENALTY ?? 0.3);
  const artifact = /(^|\/)(tests|__tests__|spec|specs|data)(\/|$)|\.(test|spec)\.|\.json$/i;
  return factor < 1 && artifact.test(title) ? factor : 1;
}

// 英文概念与文件名完整分词一致时优先实现文件。此处只调排名，不计入正文覆盖率。
export function identifierBoost(title, aliases) {
  if (!aliases.length) return 1;
  const stem = basename(title).replace(/:\d+$/, "").replace(/\.[^.]+$/, "");
  const parts = stem.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
  return aliases.some(t => t.length >= 4 && (parts.includes(t) || parts.includes(t + "s"))) ? 4 : 1;
}

export function openStore(file = dbPath()) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS nodes(
      id TEXT PRIMARY KEY, title TEXT, body TEXT, keywords TEXT, ts INTEGER);
    CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
      title, body, keywords, tokenize='unicode61 remove_diacritics 2');
  `);
  const stmt = {
    ins: db.prepare("INSERT INTO nodes(id,title,body,keywords,ts) VALUES(?,?,?,?,?)"),
    insFts: db.prepare("INSERT INTO fts(rowid,title,body,keywords) VALUES(?,?,?,?)"),
    rowid: db.prepare("SELECT rowid FROM nodes WHERE id=?"),
    delFts: db.prepare("DELETE FROM fts WHERE rowid=?"),
    del: db.prepare("DELETE FROM nodes WHERE id=?"),
    get: db.prepare("SELECT id AS id_hex,title,body,keywords FROM nodes WHERE id=?"),
    count: db.prepare("SELECT COUNT(*) c FROM nodes"),
    df: db.prepare("SELECT COUNT(*) c FROM fts WHERE fts MATCH ?"),
    find: db.prepare(`SELECT n.id AS id_hex, n.title, n.body, n.keywords, fts.body AS ftstext, -bm25(fts) AS score
                      FROM fts JOIN nodes n ON n.rowid = fts.rowid
                      WHERE fts MATCH ? AND (? = '' OR instr(lower(n.title), lower(?)) > 0) ORDER BY score DESC LIMIT ?`),
  };
  return {
    db,
    // text 只进 FTS 不进 nodes 表：检索要全文，结果展示要短 body。
    insert({ title = "", body = "", keywords = [], text = "" }) {
      const id = randomUUID().replace(/-/g, ""); // 32 位 hex，满足调用方 /[0-9a-f]{16,}/ 解析
      db.exec("SAVEPOINT node_write");
      try {
        stmt.ins.run(id, title, body, JSON.stringify(keywords), Date.now());
        stmt.insFts.run(stmt.rowid.get(id).rowid, cjk(title),
          cjk(text ? `${body}\n${text}` : body), cjk(keywords.join(" ")));
        db.exec("RELEASE node_write");
      } catch (err) {
        db.exec("ROLLBACK TO node_write; RELEASE node_write");
        throw err;
      }
      return id;
    },
    remove(id) {
      const row = id && stmt.rowid.get(id);
      if (!row) return false; // 已不存在也算成功：期望状态是"不在"
      db.exec("SAVEPOINT node_write");
      try {
        stmt.delFts.run(row.rowid);
        stmt.del.run(id);
        db.exec("RELEASE node_write");
      } catch (err) {
        db.exec("ROLLBACK TO node_write; RELEASE node_write");
        throw err;
      }
      return true;
    },
    get(id) {
      const r = stmt.get.get(id);
      return r ? { ...r, keywords: JSON.parse(r.keywords || "[]") } : null;
    },
    search(q, limit = 12, scope = "") {
      const { original, aliases, prefixes } = lexicalQuery(q);
      // 旧索引可能将相邻的英文与汉字写入了同一个词，查询时兼容旧词形。
      const toks = [...new Set([...original, ...tokens(q), ...aliases])];
      if (!toks.length) return [];
      // 只对生成的复合标识符做前缀匹配，原始查询词仍然精确匹配。
      const match = t => `"${t}"${prefixes.has(t) && !original.includes(t) ? "*" : ""}`;
      // BM25 偏爱短文档：只命中「配置」一个词的短节点会压过同时命中
      // 「cloudflare」「tunnel」的正解。所以按查询词覆盖率重新加权。
      // 覆盖率必须按 IDF 算而不是等权：「配置」「部署」几千个文件里都有，
      // 命中它们不说明什么；命中「cloudflare」才说明什么。
      const N = stmt.count.get().c || 1;
      const idf = new Map(toks.map(t => {
        const df = stmt.df.get(match(t)).c;
        const weight = aliases.length && original.includes(t) && /[a-z]/.test(t) ? 2 : 1;
        return [t, weight * Math.log((N + 1) / (df + 1))];
      }));
      const total = [...idf.values()].reduce((a, b) => a + b, 0) || 1;
        // 列权重（上游 0fbacd1 思想在词法后端的落地）：token 命中路径（title=全路径）
      // 算身份信号，满分；只命中正文（ftstext=路径+语言+全文内容）算上下文，打折。
      // 路径里出现的标识符比正文里一次提及更说明"这就是它"。CJK 概念词从不在英文
      // 路径里，所以这条只对带英文标识符的查询起作用——用 KB_W_CONTENT=1 可关掉做 A/B。
      // 默认关（=1）：CJK 概念词从不在英文路径里，列权重对 concept 切片是负收益（"cloudflare
      // tunnel 配置" gold 由 rank1 降到 2：带 tunnel 的路径吃满身份权重，压过 RUNBOOK 的正文命中）。
      // exact/bilingual 切片受益（英文标识符在路径里）。要换取更大整体收益时设 KB_W_CONTENT=0.4。
      const W_CONTENT = Number(process.env.KB_W_CONTENT ?? 1);
      return stmt.find.all(toks.map(match).join(" OR "), scope, scope, Math.max(limit * 6, 60))
        .map((r) => {
          const pathL = r.title.toLowerCase();
          const contentL = `${r.body} ${r.ftstext || ""}`.toLowerCase();
          const cov = toks.reduce((a, t) => {
            if (pathL.includes(t)) return a + idf.get(t);
            if (contentL.includes(t)) return a + idf.get(t) * W_CONTENT;
            return a;
          }, 0) / total;
          const art = retrievalPenalty(r.title, q) * identifierBoost(r.title, aliases);
          delete r.ftstext;
          return { ...r, keywords: JSON.parse(r.keywords || "[]"), score: r.score * cov * cov * art };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    },
    stats() {
      const n = db.prepare("SELECT COUNT(*) c FROM nodes").get().c;
      const kw = db.prepare("SELECT keywords FROM nodes").all()
        .reduce((s, r) => { JSON.parse(r.keywords || "[]").forEach((k) => s.add(k)); return s; }, new Set());
      return { n_nodes: n, n_edges: 0, n_keywords: kw.size, db: file };
    },
  };
}
