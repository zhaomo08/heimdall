// kb-store.mjs — 本地知识库存储层：node:sqlite + FTS5。
// graft-lite CLI 和 SqliteSink 共用这一份，进程内调用不走 IPC。
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const dbPath = () => process.env.GRAFT_DB || join(homedir(), ".graft", "graft.db");

// unicode61 分词器把连续 CJK 当成一个词，"部署笔记" 搜 "部署" 搜不到。
// 切成 bigram（写入和查询两侧都切）即可，不用换 tokenizer 牺牲英文效果。
export const cjk = (s) => (s || "").replace(
  /[぀-ヿ一-鿿豈-﫿]{2,}/gu,
  (m) => Array.from({ length: m.length - 1 }, (_, i) => m.slice(i, i + 2)).join(" "));

export const queryTokens = (q) =>
  [...new Set(cjk(q).toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || [])];

// FTS5 MATCH 语法对 - : . / " 敏感；只取字母数字词并各自加引号，永远合法。
export const toMatch = (q) => {
  const t = queryTokens(q);
  return t.length ? t.map((x) => `"${x}"`).join(" OR ") : null;
};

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
                      WHERE fts MATCH ? ORDER BY score DESC LIMIT ?`),
  };
  return {
    db,
    // text 只进 FTS 不进 nodes 表：检索要全文，结果展示要短 body。
    insert({ title = "", body = "", keywords = [], text = "" }) {
      const id = randomUUID().replace(/-/g, ""); // 32 位 hex，满足调用方 /[0-9a-f]{16,}/ 解析
      stmt.ins.run(id, title, body, JSON.stringify(keywords), Date.now());
      stmt.insFts.run(stmt.rowid.get(id).rowid, cjk(title),
        cjk(text ? `${body}\n${text}` : body), cjk(keywords.join(" ")));
      return id;
    },
    remove(id) {
      const row = id && stmt.rowid.get(id);
      if (!row) return false; // 已不存在也算成功：期望状态是"不在"
      stmt.delFts.run(row.rowid);
      stmt.del.run(id);
      return true;
    },
    get(id) {
      const r = stmt.get.get(id);
      return r ? { ...r, keywords: JSON.parse(r.keywords || "[]") } : null;
    },
    search(q, limit = 12) {
      const toks = queryTokens(q);
      if (!toks.length) return [];
      // BM25 偏爱短文档：只命中「配置」一个词的短节点会压过同时命中
      // 「cloudflare」「tunnel」的正解。所以按查询词覆盖率重新加权。
      // 覆盖率必须按 IDF 算而不是等权：「配置」「部署」几千个文件里都有，
      // 命中它们不说明什么；命中「cloudflare」才说明什么。
      const N = stmt.count.get().c || 1;
      const idf = new Map(toks.map((t) => [t, Math.log((N + 1) / ((stmt.df.get(`"${t}"`)?.c ?? 0) + 1))]));
      const total = [...idf.values()].reduce((a, b) => a + b, 0) || 1;
      return stmt.find.all(toks.map((t) => `"${t}"`).join(" OR "), Math.max(limit * 6, 60))
        .map((r) => {
          const hay = `${r.title} ${r.body} ${r.ftstext || ""}`.toLowerCase();
          const cov = toks.filter((t) => hay.includes(t)).reduce((a, t) => a + idf.get(t), 0) / total;
          delete r.ftstext;
          return { ...r, keywords: JSON.parse(r.keywords || "[]"), score: r.score * cov * cov };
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
