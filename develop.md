# heimdall（本地二开版）开发与运维手册

跨仓库的持久记忆层：一次 `heimdall search` 替代十几条 `grep` / `find` / `ls`，
回答「我以前是不是解决过类似的问题」。

本文档描述**本机这套实际在跑的部署**，不是上游 README 的翻译。

---

## 1. 这是什么，和上游什么关系

| | |
|---|---|
| 上游仓库 | <https://github.com/ArihantDeva/heimdall>（MIT，整体合并到 0.12.4；之后只 cherry-pick 共用核心，最近一次 2026-11-04 到 `0bce859`；**2026-12-16 实测原仓库及账号已 404，现以 `zhaomo08/heimdall` 独立维护**） |
| 我们的 fork | <https://github.com/zhaomo08/heimdall>（remote `origin`，只推这里，不向上游提 PR；上游更新走 sync 分支或 cherry-pick） |
| 上游后端 | `@nanonets/graft`（npm，每仓库一张图）+ bge-m3 语义层（**本部署未使用**） |
| 本地路径 | `/Users/mesay/AI/heimdall` |
| remote | `upstream` → ArihantDeva/heimdall，`origin` → zhaomo08/heimdall |

### 分支约定

| 分支 | 用途 |
|---|---|
| `main` | 纯镜像 `upstream/main`，**只快进**，不放任何本地提交 |
| `develop` | 本地二开，唯一的开发分支 |
| `sync/upstream-<sha>` | 临时合并分支，冲突在这里解决，验过了再并回 `develop` |

### 和上游的关系

本部署把检索后端换成了 `node:sqlite` + FTS5，**免编译、免模型、免额外 daemon**，
上游的 reconciler、journal、信任判定层、harness 接线全部原样复用。

上游 0.6.x 引入了 `HEIMDALL_BACKEND` / `config.json` 的 `backend` 键做后端分派，
本地实现**注册成第三个后端 `sqlite`**（另两个是 `graft`、`mnemosyne`）。
这样上游的代码路径原样保留、后续合并冲突面很小。

两边的模型是互斥的，别混用：

| | 上游 `graft` | 本地 `sqlite` |
|---|---|---|
| 索引粒度 | 每个仓库一张图（`~/Repos/*/graft`） | 跨所有仓库单一索引 |
| 检索 | `graft ask` 逐仓库 + bge-m3 全局语义层 | FTS5 BM25 + IDF 加权 |
| 写入 | `graft build` 重建，无 `insert` | 进程内增量 `insert` |
| 安装成本 | npm 装 graft + 建 venv 跑 embed-index | 零 |

代价是**只有词法检索，没有向量语义**。见第 8 节。

---

## 2. 架构

```mermaid
flowchart TB
    subgraph W["写入侧（单写者）"]
        HOOK["Claude Code PostToolUse 钩子<br/>Write / Edit 后触发"]
        CLI["heimdall hint PATH"]
        HINTS["~/.heimdall/hints.jsonl<br/>只追加，无需持锁"]
        DAEMON["heimdall daemon（launchd 常驻）<br/>fs.watch + 消费 hints + 定期审计<br/>独占 reconciler.lock"]
        JOURNAL["~/.heimdall/journal.db<br/>权威事实：路径 / 符号 / 跨文件边"]
        HOOK --> HINTS
        CLI --> HINTS
        HINTS --> DAEMON
        DAEMON -->|"从磁盘重读文件<br/>算出期望状态"| JOURNAL
    end

    subgraph R["读取侧"]
        SEARCH["heimdall search"]
        VERIFY["kb_search_verify.py<br/>查询时回磁盘复核<br/>STRONG / WEAK / REBUILT / STALE"]
        SEARCH --> VERIFY
    end

    JOURNAL -->|"投影（可重建）"| STORE
    STORE["~/.graft/graft.db<br/>SQLite FTS5 检索索引"]
    STORE --> SEARCH

    style DAEMON fill:#2d4a5e,color:#fff
    style JOURNAL fill:#4a3a5e,color:#fff
    style STORE fill:#3a5e42,color:#fff
```

两条关键设计（来自上游，值得理解）：

1. **单写者 + 电平触发**。钩子从不告诉图「改了什么」，只说「这个路径可能变了」。
   reconciler 拿到路径后回磁盘重读，让图去匹配文件。跑两次和跑一次结果完全相同，
   所以并发编辑、漏事件、乱序事件都无害。
2. **journal 是权威，索引是投影**。`graft.db` 随时可以删掉重建，
   `journal.db` 才是事实来源。

---

## 3. 从零安装

依赖：Node ≥ 22.5（本机 v26.3.0，`node:sqlite` 需要它）、Python 3（本机 3.13.7）。

```bash
# 1) 取代码
git clone https://github.com/ArihantDeva/heimdall ~/AI/heimdall
cd ~/AI/heimdall && git checkout local-sqlite-backend

# 2) 上 PATH（graft-lite 必须叫 graft，上游按这个名字找后端）
mkdir -p ~/.local/bin
ln -sf ~/AI/heimdall/bin/heimdall.js      ~/.local/bin/heimdall
ln -sf ~/AI/heimdall/bin/graft-lite.mjs   ~/.local/bin/graft

# 3) tree-sitter（决定索引深度：有 = 符号级 L3，无 = 只到文件级 L1）
python3 -m venv ~/.heimdall/venv
~/.heimdall/venv/bin/pip install tree_sitter \
  tree_sitter_python tree_sitter_javascript tree_sitter_typescript tree_sitter_java

# 4) 接线 Claude Code（写 PostToolUse 钩子到 ~/.claude/settings.json）
heimdall init --harness claude-code

# 5) 配索引范围（见第 4 节），然后首次全量索引
heimdall daemon --once --scan     # 本机 6449 文件，约 47 秒

# 6) 常驻（见第 6 节）
launchctl load ~/Library/LaunchAgents/com.heimdall.reconciler.plist

heimdall doctor                   # 应输出 HEALTHY
```

> `GRAFT` 环境变量不需要设置——代码默认就找 `~/.local/bin/graft`，
> 正好是上面软链的位置。

---

## 4. 配置

`~/.heimdall/config.json`：

```json
{
  "version": 1,
  "harness": "claude-code",
  "backend": "sqlite",
  "roots": { "~/AI": "max", "~/Code": "max" },
  "exclude": [
    "~/AI/Code/generative-ai-for-beginners",
    "~/AI/it-tools",
    "~/AI/Code/DiffSynth-Studio",
    "~/AI/rag-project01-framework",
    "~/AI/Code/llm-course-basic",
    "~/AI/Code/LangChain-Tutorials",
    "~/AI/heimdall/vendor",
    "~/AI/heimdall/eval",
    "~/AI/DeepTutor/data",
    "~/AI/shortreel/deploy/projects",
    "~/AI/wechat-daily-desk/logs"
  ]
}
```

- **`backend`** — 必须是 `sqlite`，否则 `search` / `doctor` 会走上游的每仓库
  graft 图路径，本地索引直接失效。也可以用 `HEIMDALL_BACKEND=sqlite` 临时覆盖。
- **`roots`** — 索引范围 + 深度。`max` 表示这台机器能做到的最深级别。
  深度阶梯：`path`（存在）→ `file`（+ 语言、描述）→ `symbol`（+ 每个顶层定义，
  带 `file:line`）→ `graph`（+ import / call / inherits 边）。
  `symbol` 和 `graph` 都需要 tree-sitter，没装则自动降级到 `file`，
  `heimdall doctor` 会说明原因，而不是安装失败。
- **`exclude`** — 前缀列表（本地新增）。用来排除 clone 来的三方仓库：
  教程类仓库动辄几十种语言的 README，会把检索结果淹没。**应用的运行时数据目录也要放进来**：
  2026-11-11 发现 `DeepTutor/data` 占了 journal 61% 的行（7 万多条用户 workspace 文件），
  `shortreel/deploy/projects` 的运行时 json 把 ArcReel 源码挤下第一名。
  新增 exclude 后**不用重建**：`launchctl kickstart -k gui/$(id -u)/com.heimdall.reconciler`，
  daemon 启动时 `evictExcluded` 会把命中的旧行撤出（日志里有 `exclude: forgot N`）。

**自动排除，不需要手写**：`node_modules` / `.git` / `.venv` / `dist` / `build` /
`target` / `.idea` / `coverage` / `site-packages` / `.ruff_cache` / `.pytest_cache` / `.mypy_cache` / `appendonlydir` 等目录，各类 lock 文件，
以及**全部凭证文件**（`.env*` / `*.pem` / `*.key` / `id_rsa` / `secrets.*` …）。

> ⚠️ 凭证排除是硬要求，不要放宽。索引库存的是**明文全文**，
> 一旦 `.env` 进了索引，任何一次 `kb_search` 都可能把 API key 直接打进
> agent 的上下文。规则在 `bin/lib/reconcile.mjs` 的 `SECRET_DENY`，
> 回归测试在 `tests/local-patches.test.mjs`。

改完 `roots` 或 `exclude` 后需要重建索引（第 6 节）。

---

## 5. 日常使用

### 检索

```bash
heimdall search "语音转写 生成字幕" -n 6
heimdall search "redis 连接池" --scope antigravity     # 限定路径含某关键字
```

输出每行 `[判定] 分数%  路径  [符号名:行号]`，一次约 0.15 秒。

结果每条带**可信度标记**，这是能不能直接用的依据：

| 标记 | 含义 | 该怎么做 |
|---|---|---|
| `STRONG` | 路径真实存在，且文件正文确实包含查询词 | 直接读 |
| `WEAK` | 只有词法匹配，正文没验证上 | 瞄一眼，别当结论 |
| `REBUILT` | 文件移动过，索引已自动重锚 | 可信，用新路径 |
| `STALE` / `REMOVED` | 路径已消失，节点已清理 | 忽略 |
| `NOPATH` | 手工录入的知识条目，本来就没有文件锚点 | 正常 |

分数是查询词在**文件正文**里的覆盖率（手工笔记按标题+正文算）。

### 录入可复用的结论

```bash
heimdall insert --title "标题" --body "结论正文" --keywords k1,k2
```

### 在 Claude Code 里用（MCP 原生工具）

三个工具直接可调，不经 Bash：

| 工具 | 作用 |
|---|---|
| `mcp__heimdall__kb_search` | 检索（`query`、`limit`） |
| `mcp__heimdall__kb_insert` | 录入可复用结论（`title`、`body`、`keywords`） |
| `mcp__heimdall__kb_sync` | 强制收敛索引（daemon 在跑时会直接返回「无需手工 sync」） |

接线位置（**上游的 `init` 写错了地方**，别用它注册 MCP）：

| 文件 | 内容 |
|---|---|
| `~/.claude.json` → `mcpServers.heimdall` | MCP 注册。**Claude Code 只认这份**；上游写的 `~/.claude/settings.json` 在本机不生效 |
| `~/.claude/settings.json` → `hooks.PostToolUse` | Write/Edit 后发 hint |
| `~/.claude/CLAUDE.md` | `<!-- heimdall:enforcement v1 -->` 规则块（中文改写版，保留上游标记以免 init 重复注入） |
| `~/.claude/skills/heimdall-recall/` | 用法细节（可信度标记、搜不准怎么办、`--scope` 等），按需加载 |

MCP 条目里必须带 `env: { HEIMDALL_BACKEND: "sqlite", GRAFT: "~/.local/bin/graft" }`，
否则子进程读不到后端选择会回落到上游的 graft 路径。

#### 验证接线

`claude mcp list | grep heimdall` 只说明进程能起来、协议能握手，**不说明工具真能被调到**
（当前会话的工具集在启动时就固定了，改完配置在本会话里看不到）。要真验证得起一个新进程：

```bash
# 秒表兜底：macOS 没有 GNU timeout
tr() { perl -e 'alarm shift; exec @ARGV; exit 127' "$@"; }

# A 指定工具名，验证能调到
tr 240 claude -p "用 mcp__heimdall__kb_search 搜索「语音转写 生成字幕」，limit 2。回答工具全名和首条路径。" \
  --allowed-tools "mcp__heimdall__kb_search" --output-format json \
  | python3 -c "import json,sys;d=json.load(sys.stdin);print(d['result']);print('拒绝:',d['permission_denials'],'出错:',d['is_error'])"

# B 写入 + 回读闭环
tr 240 claude -p "把「<某条结论>」记进跨仓库记忆，然后立刻检索确认能读回来。" \
  --allowed-tools "mcp__heimdall__kb_insert mcp__heimdall__kb_search" --output-format json

# C 最关键：Bash/Grep 和 kb_search 都放开，看它自己选哪个
tr 300 claude -p "我之前有没有写过<某个东西>？在哪个项目里？说明你是怎么找到的。" \
  --allowed-tools "mcp__heimdall__kb_search Bash Grep Glob Read" --output-format json
```

判定标准：`is_error: false`、`permission_denials: []`，**且 C 里它主动选了
`kb_search` 而不是 grep**——C 才是验 CLAUDE.md 规则有没有真生效的那一条，
A 和 B 只验管道通不通。

> 成本：每次 headless 跑都要重建 prompt cache，三条约 $0.6。别拿它当例行检查，
> 只在改过 MCP 接线或 CLAUDE.md 规则后跑一次。

2026-08-25 实测：A/B/C 全过，C 里新会话主动用了 `kb_search`，拿到 4 条 STRONG
后直接采信、没有再 grep 一遍。

---

## 6. 运维

### 常驻服务

LaunchAgent：`~/Library/LaunchAgents/com.heimdall.reconciler.plist`
（`RunAtLoad` + `KeepAlive`，开机自启、崩溃重拉）

```bash
launchctl list | grep heimdall                 # 查存活（第二列 0 = 正常）
launchctl unload ~/Library/LaunchAgents/com.heimdall.reconciler.plist   # 停
launchctl load   ~/Library/LaunchAgents/com.heimdall.reconciler.plist   # 起
tail -f ~/.heimdall/logs/reconciler.log        # 看日志
```

日志轮转：`~/Library/LaunchAgents/com.heimdall.logrotate.plist` 每天 04:17 跑
`scripts/rotate-log.sh`，超过 5MB 就压缩成 `reconciler.log.1.gz` 并原地截断，保留 3 份。
launchd 以追加模式写日志，截断安全，daemon 不用重启。

> 日志暴涨先查是不是有文件在被反复重建，别只想着轮转：
> `sqlite3 ~/.heimdall/journal.db 'select generation,path from paths order by generation desc limit 10'`
> —— 2026-09 就是 shortreel 的 `.project.json.lock` 一个文件被重建了 150 万次。

### 例行检查

```bash
heimdall doctor            # 综合健康检查，应输出 HEALTHY（约 0.4 秒）
heimdall verify --json     # 只读漂移检查；有漂移 exit 1
graft stats                # 索引规模
```

检索质量评测（改检索逻辑、同步上游前后各跑一次对比）：

```bash
node scripts/eval-search.mjs -v   # hit@1/3/10、MRR，按 exact / concept 分组
```

评测集在 `eval/search-queries.json`：22 条，取自 Claude/Codex 真实搜过的词，
答案都在磁盘上 grep 核实过。`exact` = 带专有名词/标识符，`concept` = 纯中文
概念词查英文代码（纯词法的弱项）。`eval/` 已加进 `config.exclude`，否则评测文件
自己逐字含所有查询，会霸占第一名。2026-09-30 基线：

| 分组 | hit@1 | hit@3 | MRR |
|---|---|---|---|
| all (22) | 59% | 82% | 0.689 |
| exact (13) | 69% | 92% | 0.782 |
| concept (9) | 44% | 67% | 0.556 |

2026-11-04（同步后）：all hit@3 77% / MRR 0.629，concept hit@3 **56%**（比基线掉一条）。
检索代码没变，掉的原因在索引内容：`ArcReel project.json …` 的 top1 是
`shortreel/deploy/projects/` 下的运行时数据，挤掉了源码。

2026-11-11 加了 `bilingual` 组：同 9 条 concept 查询补上通用英文词（不含需要事先知道的
标识符），衡量 CLAUDE.md / heimdall-recall 里「中英文一起写」这条规则的效果：

| 分组 | hit@1 | hit@3 | hit@10 | MRR |
|---|---|---|---|---|
| concept (9) | 56% | 56% | 56% | 0.556 |
| bilingual (9) | 56% | 67% | **100%** | 0.658 |

补英文词后答案全部进前 10，但排序不够靠前。

2026-11-15（`fc7b96a`）：`search()` 加了测试/规格产物降权（命中 `tests/`/`__tests__`/
`spec/`/`specs` 或 `*.test.*`/`*.spec.*` 文件名 ×0.3，env `KB_ARTIFACT_PENALTY` 可关）
和列权重（路径命中满分、正文打折，默认关，env `KB_W_CONTENT=0.4` 开）。冻结
`~/.graft` 快照做确定性 A/B（避免 daemon 漂移），全切片不退步：

| 分组 | hit@3 | hit@10 | MRR |
|---|---|---|---|
| exact (13) | 92% | 100% | 0.772 |
| concept (9) | 56% | 56% | 0.556 |
| bilingual (9) | 89% | 100% | 0.696 |

下一步：`data/`、`*.json` 降权（`tests/`/`spec/` 已落地）；概念召回的语义腿
（纯中文概念词查英文代码是召回失败——bigram 一个都不匹配，词法到顶，只有双语
扩展或接 memmy 向量检索 + RRF 能动 concept 切片）。

`verify` 输出里的 `pending` 是**未解析的跨文件边**（比如 import 了三方库，
目标符号不在索引内），不是待办队列，数字大属正常。`queued` 才是待处理的
hint 队列，长期非 0 才说明 daemon 没在消费。

### 重建索引

改了 `roots` / `exclude`，或怀疑索引脏了：

```bash
launchctl unload ~/Library/LaunchAgents/com.heimdall.reconciler.plist
rm -f ~/.heimdall/reconciler.lock ~/.heimdall/journal.db* ~/.graft/graft.db*
heimdall daemon --once --scan          # 本机约 47 秒
launchctl load ~/Library/LaunchAgents/com.heimdall.reconciler.plist
```

只重建检索索引、保留 journal 是不行的——投影是在 reconcile 过程中写的，
两个库要一起清。

### 磁盘占用

2026-11-11（清理 + VACUUM 后）：约 108k 个节点、16 万条边，`journal.db` 139M、`graft.db` 295M。
（2026-08 初建时约 24500 节点 / 71M / 56M，之后 roots 内新增项目和 graph 级边带来的增长。）

> 首次 `--scan` 后 `graft stats` 会显示约 33000 个节点，随后被定期审计收敛到
> 约 24500 —— 这是自愈在清理首扫的冗余投影，不是掉数据。判断标准是
> `heimdall verify --json` 里的 `nodes` 和 `graft stats` 的 `n_nodes` 是否一致
> （差值应等于你手工 `insert` 的知识条目数）。
WAL 涨得比较快，定期收一下：

```bash
launchctl unload ~/Library/LaunchAgents/com.heimdall.reconciler.plist
sqlite3 ~/.graft/graft.db   "PRAGMA wal_checkpoint(TRUNCATE); VACUUM;"
sqlite3 ~/.heimdall/journal.db "PRAGMA wal_checkpoint(TRUNCATE); VACUUM;"
launchctl load ~/Library/LaunchAgents/com.heimdall.reconciler.plist
```

### 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| `another writer holds the lock — exiting` | 有残留进程。`pgrep -fl heimdall` 找出来 kill，再删 `~/.heimdall/reconciler.lock` |
| 搜不到刚写的文件 | 看 daemon 存活 + `~/.heimdall/logs/reconciler.log`；正常应在 4 秒内入索引 |
| 结果全是 `WEAK` | 查询词太抽象。词法检索认具体的词（`"faster-whisper 转写 SRT"`），不认描述（`"处理音频的那个东西"`） |
| `doctor` 卡很久 | 本地已修（macOS 无 GNU `timeout`）。若换机器仍卡，检查 `bin/kb-health.sh` 的 perl 兜底是否生效 |
| 索引膨胀 | 检查 `exclude` 是否漏了大的三方 clone；`DIR_DENY` 只挡目录名，不挡整个仓库 |

### 跟上游同步

**策略（2026-11-04 起）：不再整体合并，只 cherry-pick 共用核心。**
上游 0.12.4 之后的主线是 graft + bge-m3 语义层（warm worker、embed-index、
LongMemEval、people.db），本机 sqlite 后端用不上；两边又都在改 `skipPath` /
audit / extract 这几块，整体合并每次都是手工冲突。值得拿的只有共用核心的正确性
和性能修复：reconciler、journal、reconcile、extract、lock、hints、kb-health。

节奏：一两个月看一次，或遇到核心 bug 时看。
上游代码之外的新技术（hook/MCP 新能力、node:sqlite、tree-sitter、embedding）用
`heimdall-upstream-monitor` skill 一起查，它带检查清单、判断标准和跟进记录。

```bash
./scripts/sync-upstream.sh   # 只读；末尾列出「改了共用核心、尚未挑过」的上游提交
git checkout -b sync/upstream-<sha> develop
git cherry-pick -x <sha>     # 逐个挑；-x 留下来源，脚本靠它把挑过的从候选里去掉
```

评估过、决定不挑的提交写进脚本里 `PICKED+=` 那一行，下次就不会再列出来。
`--prepare`（整体合并）留着，只在打算重新整体跟上游时用。

2026-12-04：从上游 `7831c7d` 仅手工移植两处防御检查：journal 拒绝缺失或 null 的 `node_id`（事务回滚保留原节点及事实历史）；daemon 在接触配置、锁和数据库前拒绝未知参数，返回 2。未整包合并，保留本地事实历史、性能、启动审计与排除规则。新增 `tests/defensive-validation.test.mjs`，覆盖参数拒绝、事务回滚及隔离 SQLite CLI 写入回读。检索评测前后各组一致（hit@3：exact 92%、concept 56%、bilingual 89%）。 全量测试修改前 470 过 / 4 失败，修改后 473 过 / 同样 4 失败（上游语义层缺少 sqlite_vec）；本次无新增失败。reconciler 已重载，日志确认启动审计和正常 reconcile。

2026-11-04 挑入 8 个（`develop` 上 `20c7347..ac6f334`）：凭据文件排除 + doctor
报告、`/var/folders`·`/etc`·`/Applications` 等不入索引并撤销已入行
（`evictExcluded`，重启 daemon 时执行）、大文件流式 hash、audit/journal 性能、
doctor 漂移判定。手工适配点：`skipPath` 两边规则合并；`extract.mjs` 里上游的
`factSource` 本地没有，换成 `promptsDir()`；`SECRET_DENY` 放行
`.env.example` 等模板（与上游 `isCredentialPath` 一致）。新增 3 个红的测试
（`query-concurrency` 两条、`index-composition` 的 `status()`）需要语义层 venv
里的 `sqlite_vec`，与本机后端无关。
**那次是在现役目录里直接切分支做的，违反了下面的 worktree 约定**，侥幸没出事；
下次在 `$TMPDIR` 下建 worktree 挑。

`--prepare` 在 `$TMPDIR/heimdall-sync` 建 worktree 做合并（本目录是 MCP / daemon 的现役
代码，不能在这里切分支、留冲突标记；也不能放在 `~/AI`、`~/Code` 这些监听根下，否则会被整份索引）。按脚本末尾打印的清单在 worktree 里逐条验证，
全过了再并回 `develop`，最后 `launchctl kickstart -k gui/$(id -u)/com.heimdall.reconciler`
让 daemon 换上新代码（MCP 每次调用都 spawn 新进程，不用重启）。

**注意：无冲突 ≠ 安全，测试全绿也 ≠ 安全。** 0.6.1 那次合并踩到两个坑，都不报冲突、
测试也全绿：

1. `bin/kb-search.sh` 干净自动合并，但内容被整体重写成"遍历 `~/Repos` 逐仓库
   `graft ask`"，直接废掉本地检索。→ 所以要**实测检索**。
2. `runInsert` 被改成往 hint 队列丢一个 `<cwd>/<title>.fact.md` 的假路径
   （上游的 graft 没有 `insert`）。路径不存在，reconciler 见到就撤销，
   **静默丢数据**，而且返回 exit 0。→ 所以要**实测写入后能不能读回来**。

0.12.4 那次（2026-09-29）又踩到两个：

3. 上游 0.11 把 `kb_search_verify.py` 的判定 CLI 和 `kb-search.sh` 里的
   `VERIFY=` 当死代码删了（它那边确实没调用方），而 `run_sqlite` 全靠它出判定。
   `VERIFY=` 那几行是**自动合并删掉的，不报冲突**。→ 解法：verify.py 整份保留本地版，
   `run_sqlite` 里用 `local VERIFY=` 自给自足，不再依赖全局变量。
4. 上游测试写死 `/usr/bin/python3` + `PATH=/usr/bin:/bin`，本机的 `/usr/bin/python3`
   是 Xcode 桩（未同意 license 时直接 exit 69），会冒出 ~20 个假红。
   排查方法：临时把这两处换成 `/usr/local/bin/python3` 再跑，剩下的才是真问题。
   `c11-observability` 需要上游语义层 venv 里的 sqlite-vec，sqlite 后端用不到，可忽略。

上游换的是模型不是实现细节，凡是本地和上游语义分岔的地方，都要按行为验证，
不能只看能不能 build、测试红不红。

脚本的补丁清单是从 git 现算的（`git diff --name-only $(merge-base) develop`），
加了新补丁自动进报告，不需要手工维护列表。

---

## 7. 二开改动清单

分支 `local-sqlite-backend`，提交 `d1452df`。

### 新增

| 文件 | 作用 |
|---|---|
| `bin/lib/kb-store.mjs` | 存储层：FTS5 + BM25；CJK 切 bigram；IDF 加权覆盖率排序 |
| `bin/graft-lite.mjs` | graft 协议兼容 CLI（`insert` `delete` `get` `retrieve` `explore` `query` `stats`） |
| `bin/lib/sink.mjs` → `SqliteSink` | 进程内写入。上游每插一个节点 fork 一次 graft 进程（约 70ms），6449 个文件因此要约 40 分钟；改为进程内后 **47 秒** |
| `tests/graft-lite.test.mjs` | graft 协议契约测试（8 例） |
| `tests/local-patches.test.mjs` | 下述修复的回归测试（6 例） |
| `scripts/sync-upstream.sh` | 跟进上游的只读检查 + 合并分支准备 |
| `bin/kb-search.sh` → `run_sqlite()` | 注册成上游可插拔机制里的 `sqlite` 后端 |
| `bin/kb-health.sh` → 后端分岔 | `backend=sqlite` 时跑本地检查，上游的每仓库图检查原样保留 |
| `bin/lib/backend.mjs` | 后端解析的唯一出处（env > config > graft），JS 侧和两个 shell 脚本口径一致 |
| `cli-main.mjs` → `runInsert` | sqlite 后端走真 insert。上游 0.6 改成只发一个 `<cwd>/<title>.fact.md` 的 hint，那个路径不存在，reconciler 见到就撤销 = 静默丢数据。上游 0.11 起改成写 `~/heimdall-notes/facts/*.md` 卡片再建 embedding 索引，sqlite 后端仍先截走，不落卡片 |
| `cli-main.mjs` → `runReconcile` | daemon 持锁时返回 0 并说明，不再报错。原来 exit 1 + 空 stdout 会让 MCP 的 `kb_sync` 一律 isError |

### 修复的上游 bug（都与后端无关，上游同样中招）

| 文件 | 问题 | 后果 |
|---|---|---|
| `bin/kb_search_verify.py` | symbol 节点锚点是 `path:line`，行号没剥掉 | `os.path.exists()` 恒 False → 正确节点被判 `STALE` 后**删除**。搜一次就啃掉一块符号索引 |
| `bin/kb_search_verify.py` | 每条候选都 spawn 一次 `graft get` 取正文，而 sqlite 的 retrieve 已经带了 | 一次检索启动 12 个 node 进程，延迟 0.55–0.9s → 改后 0.15s。输出同时精简为单分数、路径不重复（`cov` 对 file 节点恒 0，并排显示只会误导） |
| `bin/kb_search_verify.py` | 分词正则只认 ASCII | 中文查询提取出空集合 → `cov` 恒 0、`content_score` 恒 `None` → 一律判 `WEAK`。STRONG/WEAK 这个核心信号对中文完全失效 |
| `bin/kb-health.sh` | 用了 GNU `timeout`，macOS 不带 | 每个调用都 command-not-found → 误判 daemon 挂了 → 进 10 分钟空转后失败。改用 perl 兜底（`exec` 失败必须显式 `exit 127`，否则会把「后端不存在」伪装成健康）。冒烟查询也不再硬编码作者个人库里的短语 |
| `bin/lib/reconcile.mjs` | 无凭证文件过滤 | 正文入索引后 `.env` 明文会进库 —— 加 `SECRET_DENY`。同时补 IDE / 构建产物 / lock 文件规则，以及 `config.exclude` |
| `bin/lib/reconcile.mjs` | 运行时高频变动文件（`*.lock` / `*.db` / `*.sqlite` 及 `-wal/-shm` / `*.log`）照样入索引 | daemon 无限重建（单个锁文件 150 万次），日志 5 周涨到 48 万行。加 `CHURN_DENY`；并抽出 `denied()` 让 reconcile/audit 也认排除规则 —— 否则规则后加时，已入索引的同类文件永远撤不掉，还会被 audit 反复判漂移 |

### 一处设计补齐

`sink.mjs` 给 file 节点补了**文件正文入 FTS**（只进 FTS，不进 `nodes` 表，
所以结果展示仍是短 body）。上游 file 节点的 body 只存路径，靠 embedding 硬扛
语义匹配；换成词法后端后不索引正文就基本没有召回。单文件上限 96KB，
二进制跳过。

---

## 8. 已知限制与取舍

1. **纯词法检索，没有向量语义。**
   用具体的词有效，抽象描述无效。
   升级路径写在 `bin/graft-lite.mjs` 顶部的 `ponytail:` 注释里：
   在 `search()` 里并一路 embedding 召回，和 BM25 结果做 RRF 融合。
   本地嵌入模型是唯一的新增依赖，其余架构不用动。

2. **没有 `explore` 二次召回（2026-09-30 去掉）。**
   原实现「取 top 命中的 keywords 再召回一轮」，但节点 keywords 只有语言标签
   （typescript / markdown），等于随机捞同语言文件：实测全是 WEAK、正文覆盖
   0–33%，白占一半输出。`graft-lite explore` 命令还在（协议兼容），检索不再调用。
   journal 里有跨文件边但没投影到检索索引，真要做"相关工作"应从这里入手。

3. **Go / Rust 只能到文件级。**
   `vendor/graphify` 的 tree-sitter 语言表里没有这两个（有 python / js / ts /
   java / c / cpp / c# / kotlin / scala / php / ruby / lua / swift）。

4. **上游测试 `EC-035` 偶发失败。**
   mtime 秒级精度的时序问题，原版跑 4 次红 2 次，与本地改动无关。

5. **索引库无加密。**
   `~/.graft/graft.db` 是明文全文。凭证文件已排除，但如果你的源码里硬编码了
   密钥，它照样会进索引。这是又一个别在代码里写密钥的理由。
