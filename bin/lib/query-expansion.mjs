// 英文扩展仅参与召回，不替代原查询做正文核验。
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

// 词法通道使用开发术语。下划线表示同一个复合标识符的词边界。
// 不把文件名、仓库名或整句查询作为映射键。
const concepts = [
  [/连接池/, "connection_pool"], [/访问令牌/, "access_token"], [/刷新令牌/, "refresh_token"],
  [/请求超时/, "request_timeout"], [/重试间隔/, "retry_delay retry_after"], [/限流/, "rate_limit"],
  [/缓存键/, "cache_key"], [/用户信息|用户资料/, "user_profile user_info"],
  [/配置文件/, "config_file"], [/配置/, "config"], [/会话/, "session"], [/缓存/, "cache"],
  [/文件名/, "file_name"], [/文件路径/, "file_path"], [/环境变量/, "env"],
  [/邮件/, "email mail"], [/数据库/, "database sqlite"], [/备份|快照/, "backup snapshot"],
  [/工作区|工作树/, "workspace worktree"], [/主仓库/, "primary"], [/差异|改动/, "diff changed_files"],
  [/补丁/, "patch"], [/排队|入队|队列/, "enqueue queue"], [/编辑/, "edit"],
  [/监听/, "watch"], [/深度/, "depth"], [/并发写|互斥|进程锁/, "lock exclusive"],
  [/编程助手|适配器/, "adapter harness"], [/后端/, "backend"], [/上下文/, "context"],
  [/向量/, "vector embedding"], [/融合/, "fusion fuse"], [/索引/, "index"],
  [/分词/, "tokenize tokens"], [/打分|评分|排序/, "score rank"], [/同义词|查询扩展/, "synonym expansion"],
  [/核实|核验|校验/, "verify verified"], [/抽取|提取/, "extract"], [/符号/, "symbol"],
  [/待解决|待处理/, "pending"], [/图关系|图边/, "edge edges"], [/状态/, "state"],
  [/类定义/, "class"],
];
const actions = [
  [/获取|读取|查询/, "get fetch read"], [/加载/, "load"], [/保存|写入/, "save write"],
  [/创建|新建/, "create"], [/删除|移除/, "delete remove"], [/更新/, "update"],
  [/刷新/, "refresh"], [/解析/, "parse"], [/恢复|还原/, "restore"], [/验证|校验/, "validate"],
  [/监听/, "watch"], [/扩展/, "expand"], [/搜索|检索/, "search"],
];

export function identifierTerms(query) {
  if (process.env.KB_QUERY_EXPANSION === "0" || !/\p{Script=Han}/u.test(query)) return [];
  const collect = list => list.filter(([re]) => re.test(query)).flatMap(([, words]) => words.split(" "));
  const nouns = collect(concepts);
  const prefixes = collect(actions);
  const extra = new Set();
  // FTS5 把 snake_case 切为短语，camelCase 则保留为一个词。
  function add(word) {
    extra.add(word);
    if (word.includes("_")) extra.add(word.replaceAll("_", ""));
  }
  for (const word of nouns) add(word);
  for (const [term, words] of terms) {
    if (query.includes(term)) for (const word of words.split(" ")) add(word);
  }
  // 混写时保留原标识符，也尝试它作为限定前缀，如 Redis + 连接池。
  const qualifier = query.match(/\b([a-zA-Z][a-zA-Z0-9]{1,23})\s*(?=\p{Script=Han})/u)?.[1];
  if (qualifier) prefixes.unshift(qualifier.toLowerCase());
  if (nouns.includes("pending")) prefixes.push("pending");
  if (!prefixes.length && nouns[0]?.includes("_")) prefixes.push("get", "create");
  for (const prefix of prefixes.slice(0, 3)) {
    for (const noun of nouns.slice(0, 3)) {
      if (prefix !== noun && !noun.startsWith(prefix + "_")) add(prefix + "_" + noun);
    }
  }
  return [...extra].slice(0, 20);
}
