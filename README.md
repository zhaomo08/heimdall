# Heimdall

**给 AI 编程助手用的本地跨仓库检索层：先查以前写过什么，再开始实现。**

[![许可证：MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

当前仓库由 [zhaomo08/heimdall](https://github.com/zhaomo08/heimdall) 独立维护，主要使用 **Node.js 内置 SQLite + FTS5** 后端。代码和笔记统一在本机索引，通过 CLI 或 MCP 返回带路径、可信度标记的检索结果。

本分支源自 Arihant Deva 的 Heimdall，整体同步至上游 0.12.4 后逐步适配本地后端，并摘取部分共用核心修复。2026-12-20 复核时，原上游仓库与作者账号均返回 404；原因尚未确认。保留原 MIT 许可证和版权声明。

## 当前能力

- **跨项目全文检索**：统一索引配置目录下的代码和文档；FTS5 BM25 结合 IDF 加权查询词覆盖率排序。
- **中英文混合查询**：中文连续字符切为 bigram，支持中文笔记与英文标识符一起检索。
- **查询时核实**：读取磁盘上的文件正文，区分已核实命中、弱匹配、失效路径和无路径笔记。
- **持续增量索引**：文件监听、编辑后的 hint、定期审计共用 reconciler；单写者锁和 journal 管理收敛。
- **可选符号提取**：安装 Python tree-sitter 及相应语言包后提取符号和关系；未安装时降级到文件级。
- **源码优先排序**：测试、规格、`data/` 和 JSON 文件默认软降权，仍保留检索机会；支持排除运行时目录。
- **CLI 与 MCP**：`search`、`insert`、`hint` 等命令，以及 `kb_search`、`kb_insert`、`kb_sync` 三个 MCP 工具。

这套 SQLite 检索是**词法检索**。当前使用路径不需要 embedding 模型、向量数据库、Graft 后端守护进程或 LLM API。仓库仍保留原上游的语义检索与其他后端代码，它们不代表本分支 SQLite 路径已启用的能力。

## 工作方式

```mermaid
flowchart LR
    F[代码与文档] --> R[reconciler 单写者]
    H[编辑 hook / hint] --> R
    R --> J[journal.db：路径与提取状态]
    R --> S[graft.db：SQLite FTS5 索引]
    Q[CLI / MCP 查询] --> S
    S --> V[回磁盘核实]
    V --> A[可信度标记与文件路径]
```

编辑 hook 只追加“这个路径可能变了”的提示；reconciler 重新读取文件后更新状态。`journal.db` 管理文件归属与索引状态，`graft.db` 是检索投影。手工 `insert` 的无路径笔记也存放在 `graft.db`，备份时两个数据库都要保留。

## 安装与首次运行

需要 **Node.js ≥ 22.5**（包含 `node:sqlite`）、Python 3 和 Bash。符号提取额外依赖 tree-sitter；SQLite CLI/MCP 的运行不需要安装 npm 依赖。

```bash
git clone --branch develop https://github.com/zhaomo08/heimdall.git ~/AI/heimdall
cd ~/AI/heimdall

mkdir -p ~/.local/bin ~/.heimdall
ln -s "$PWD/bin/heimdall.js" ~/.local/bin/heimdall
ln -s "$PWD/bin/graft-lite.mjs" ~/.local/bin/graft
export PATH="$HOME/.local/bin:$PATH"
export GRAFT="$HOME/.local/bin/graft"
```

上面的软链命令适用于首次安装；若目标已存在，先核实其用途再调整。`graft` 在这里指向本仓库的兼容 CLI `graft-lite.mjs`。

创建 `~/.heimdall/config.json`；已有配置时合并所需字段，保留原有内容：

```json
{
  "version": 1,
  "backend": "sqlite",
  "roots": {
    "~/AI": "max",
    "~/Code": "max"
  },
  "exclude": [
    "~/AI/heimdall/vendor",
    "~/AI/heimdall/eval"
  ]
}
```

把 `roots` 改为自己的项目目录，把第三方源码、缓存与应用运行时数据加入 `exclude`。首次运行 `heimdall init` 会在新配置中写入 `backend: "sqlite"`。手动配置请加上此字段，历史配置缺少该字段时沿用 graft。也可用环境变量 `HEIMDALL_BACKEND=sqlite` 覆盖。

```bash
# 首次扫描，完成后退出
heimdall daemon --once --scan

# 常驻监听：在独立终端运行，或交由进程管理器托管
heimdall daemon
```

macOS 可使用 launchd，Linux 可使用 systemd 托管常驻命令。服务需要使用 Node 的绝对路径，并设置可用的 Python 路径与 `GRAFT` 环境变量；上述命令不会自动安装常驻服务。

开发依赖可用 `npm ci --ignore-scripts` 安装。包元数据指向独立维护仓库，安装后由使用者显式执行初始化。

### 可选：启用符号级索引

```bash
python3 -m venv ~/.heimdall/venv
~/.heimdall/venv/bin/pip install tree_sitter \
  tree_sitter_python tree_sitter_javascript tree_sitter_typescript tree_sitter_java

heimdall depth ~/AI/heimdall/bin/heimdall.js
```

深度依次为 `path` → `file` → `symbol` → `graph`，`max` 根据本机能力选择。语法包按需安装；支持某一种语言不代表所有语言都可提取符号。当前提取器中的 Go、Rust 按文件级处理。

## 常用命令

```bash
# 用具体词查已有实现；中文概念同时带英文词，通常更容易召回
heimdall search "中文 分词 全文检索 tokenizer bigram fts5" -n 6
heimdall search "single writer lock" --scope heimdall

# 录入可复用结论（无文件锚点的笔记）
heimdall insert --title "重试策略" \
  --body "重试前先核实上次操作的回执，避免重复提交。" \
  --keywords retry,idempotency

# 编辑后提示索引器检查该路径
heimdall hint "$PWD/README.md"

# 运行健康检查与只读漂移检查
heimdall doctor
heimdall verify --json
```

| 标记 | 含义 |
|---|---|
| `STRONG` | 路径存在，且文件正文对查询词的覆盖率达到核实阈值；可定位阅读，不等于实现已通过正确性验证 |
| `WEAK` | 匹配较弱或正文未能核实，需要进一步检查 |
| `REBUILT` | 失效锚点已重新定位 |
| `STALE` / `REMOVED` | 路径失效，应忽略该结果 |
| `NOPATH` | 手工笔记等没有文件锚点的条目 |

纯中文查询会按内置术语表补充英文关键词，例如“字幕”补充 `subtitle srt transcribe`。可信度按用户原词回磁盘核实。设置 `KB_QUERY_EXPANSION=0` 可在同一索引上对比效果。

## 工作区检索、诊断与恢复

在已监听主仓库的 Git worktree 中，普通 SQLite 搜索先展示当前分支正文核实的命中，再补其他项目。输出标明工作区路径和分支。使用 `heimdall search "查询词" --workspace --json` 可以只查当前 checkout。工作区查询即时读取 Git 跟踪文件和未忽略的新文件，遵守凭证和主仓库排除规则，跳过符号链接、二进制和超过 256 KiB 的文件。耗时随工作区文件数增长。

`heimdall doctor` 对 SQLite 运行查询冒烟和漂移检查。使用 `heimdall verify --json` 查看漂移路径、排队时间和 reconciler 上次记录的审计与错误。旧 daemon 没有状态记录时该字段为 null。

```bash
snapshot=$(heimdall backup) && heimdall restore "$snapshot" "$HOME/heimdall-restore-check"
HOME="$HOME/heimdall-restore-check" HEIMDALL_BACKEND=sqlite GRAFT_DB="$HOME/heimdall-restore-check/.graft/graft.db" heimdall search "已知笔记标题"
```

`backup` 把 journal 与 FTS 库写入 `~/.heimdall/backups/snapshot-*`，使用 SQLite 备份接口和完整性检查。常驻服务在两批任务之间处理备份请求，升级后需要先让常驻进程加载新版。服务停止时 CLI 自行持锁。恢复目标必须是全新目录，包含两份数据库。根目录配置与源码仍由原机器管理。建议保留最近 7 份通过恢复验证的快照，另存一份到备份盘；当前保留与异机复制由使用者管理。

## 接入编程助手

通用 MCP stdio 入口：

```bash
HEIMDALL_BACKEND=sqlite GRAFT="$HOME/.local/bin/graft" \
  node ~/AI/heimdall/bin/heimdall.js mcp
```

在支持 MCP 的客户端中使用以下服务器条目；将路径替换为本机的**绝对路径**：

```json
{
  "mcpServers": {
    "heimdall": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/heimdall/bin/heimdall.js", "mcp"],
      "env": {
        "HEIMDALL_BACKEND": "sqlite",
        "GRAFT": "/absolute/path/to/.local/bin/graft"
      }
    }
  }
}
```

| 工具 | 参数与作用 |
|---|---|
| `kb_search` | `query`、可选 `n`：检索并核实结果，SQLite 可传 `scope` 限制路径和 `json: true` 读取含匹配片段、正文覆盖率的 JSON 文本 |
| `kb_insert` | `title`、`body`、可选逗号分隔的 `keywords`：录入笔记 |
| `kb_sync` | 无参数：请求索引收敛；已有 daemon 时提示由它持续处理 |

Claude Code 在 `~/.claude.json` 注册 MCP；Codex 使用 `~/.codex/config.toml` 的 MCP 配置格式。仓库保留 `heimdall init --harness ...` 的适配器，但其中部分仍沿用上游安装路径与配置约定，需核实生成结果。CLI、MCP 和编辑后的 hint hook 可以分别接入；本机接线细节见 [开发与运维手册](develop.md)。

## 配置与数据

| 位置 | 用途 |
|---|---|
| `~/.heimdall/config.json` | 后端、索引根目录、排除列表 |
| `~/.heimdall/journal.db` | 路径、节点归属、关系和收敛状态 |
| `~/.heimdall/hints.jsonl` | 待检查路径的提示队列 |
| `~/.heimdall/reconciler.lock` | 单写者锁 |
| `~/.graft/graft.db` | FTS5 检索索引及手工笔记；历史路径名不代表在运行 Graft daemon |

`GRAFT_DB` 可覆盖检索数据库路径。调整 `exclude` 后重启 reconciler，启动时会撤出被排除的旧条目。索引数据库是明文文件；内置凭证路径排除不能识别源码中所有硬编码敏感内容。备份使用 SQLite 备份接口，避免在运行中直接复制或删除数据库文件。

排序可调项：`KB_ARTIFACT_PENALTY` 默认 `0.3`（设为 `1` 关闭产物降权）；`KB_W_CONTENT` 默认 `1`（调整正文与路径命中的相对权重）。修改前后应在同一索引快照上评测。

## 代码与验证

| 路径 | 职责 |
|---|---|
| `bin/heimdall.js` / `bin/lib/cli-main.mjs` | CLI 入口与分派 |
| `bin/heimdall-reconciler.mjs` | 文件监听、hint 消费与审计 |
| `bin/lib/journal.mjs` / `reconcile.mjs` | 权威状态与收敛逻辑 |
| `bin/lib/kb-store.mjs` / `bin/graft-lite.mjs` | SQLite FTS5 存储与兼容 CLI |
| `bin/kb-search.sh` / `bin/kb_search_verify.py` | 检索与磁盘核实 |
| `bin/lib/mcp-server.mjs` | MCP stdio 服务 |
| `bin/lib/extract.mjs` / `heimdall_extract.py` | 文件与符号提取 |
| `eval/` / `scripts/eval-search.mjs` | 检索质量评测 |
| `tests/` | 功能与不变量测试 |

```bash
npm run test:sqlite
node --test tests/
node scripts/eval-search.mjs -v

# 可选：扩展的 TypeScript 检查
npm install --ignore-scripts
./node_modules/.bin/tsc --noEmit -p tsconfig.json
```

评测集使用维护者本机项目路径，换机器需要先调整 gold 路径，不能把历史指标当成通用基准。仓库仍包含依赖上游语义层环境的测试；缺少 `sqlite_vec` 时，完整测试集可能有相关失败，需与 SQLite 后端回归分开判断。

## 来源与许可证

基于 Arihant Deva 的 Heimdall 二次开发，当前维护仓库为 [zhaomo08/heimdall](https://github.com/zhaomo08/heimdall)，开发与默认展示分支为 `develop`。保留原上游代码与提交历史，SQLite 检索路径由本仓库维护。

项目遵循 [MIT 许可证](LICENSE)。`vendor/` 中第三方组件的许可见各自目录。
