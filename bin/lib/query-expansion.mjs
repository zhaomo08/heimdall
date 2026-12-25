// 只扩展未带英文的中文查询，保留原词；覆盖率核实仍使用用户原句。
const terms = new Map([
  ["字幕", "subtitle srt transcribe"], ["语音识别", "speech recognition transcribe whisper"],
  ["日志轮转", "log rotate"], ["单写者", "single writer lock"], ["进程存活", "pid stale"],
  ["分词", "tokenizer"], ["全文检索", "full text search"], ["凭证", "credential secret"],
  ["不入索引", "exclude index"], ["上游同步", "upstream sync"], ["合并分支", "merge"],
  ["连接池", "connection pool"], ["重试", "retry"], ["超时", "timeout"],
]);
export function expandQuery(query) {
  if (process.env.KB_QUERY_EXPANSION === "0" || /[a-z]/i.test(query)) return query;
  return [query, ...Array.from(terms).filter(([term]) => query.includes(term)).map(([, words]) => words)].join(" ");
}
