# Heimdall

给 AI 编程助手用的本地跨仓库搜索工具。用中文或代码标识符找回以前的实现，在 Git worktree 中优先查看当前分支的代码。

[![许可证 MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![维护分支 develop](https://img.shields.io/badge/branch-develop-28754e)](https://github.com/zhaomo08/heimdall/tree/develop)

```bash
heimdall search "日志轮转"
heimdall search "reconcilePath" --workspace
heimdall search "single writer lock" --scope heimdall --json -n 3
```

| 场景 | Heimdall 怎么处理 |
|---|---|
| 想找其他项目里的实现 | 在配置的项目目录中检索代码、文档和手工笔记，用 SQLite FTS5、BM25 和查询词覆盖率排序。 |
| 正在 Git worktree 里改代码 | 主仓库在监听范围内时，优先返回当前工作区的强匹配，排除主仓库的旧副本，再补其他项目的结果。 |
| 只记得中文功能名 | 用常见开发术语匹配英文标识符，支持纯中文和中英文连写。正文核实仍使用原查询。 |
| 需要判断结果是否可用 | 查询时重新读取磁盘文件并标记可信度。JSON 结果可提供命中片段和正文覆盖率。 |

本仓库独立维护，**默认分支和日常开发分支为 `develop`**。`main` 保存历史上游代码，已归档分支可在 [标签列表](https://github.com/zhaomo08/heimdall/tags) 中按 `archive/` 查找。

## 从源码运行

准备带 `node:sqlite` 的 Node.js、Python 3、Bash 和 Git。建议使用 Node.js 22.13 或更高版本。SQLite CLI 和 MCP 只依赖本地运行环境，无需安装 npm 依赖、下载模型或配置 API 密钥。

```bash
git clone --branch develop https://github.com/zhaomo08/heimdall.git ~/AI/heimdall
cd ~/AI/heimdall
mkdir -p ~/.local/bin ~/.heimdall
ln -s "$PWD/bin/heimdall.js" ~/.local/bin/heimdall
export PATH="$HOME/.local/bin:$PATH"
```

软链命令用于首次安装。已有同名命令时先用 `command -v heimdall` 确认路径。SQLite 搜索默认使用仓库内的 `bin/graft-lite.mjs`，如已设置 `GRAFT`，请指向该兼容程序的绝对路径。

在 `~/.heimdall/config.json` 中配置项目目录。已有配置时合并所需字段。请显式选择 `sqlite`，历史配置缺少后端字段时会回落到 `graft`。环境变量 `HEIMDALL_BACKEND` 优先于配置文件。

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

把 `roots` 换成自己的源码目录，将大型第三方仓库、缓存和运行时数据加入 `exclude`。首次扫描后先执行一次查询，再启动持续监听。

```bash
heimdall daemon --once --scan
heimdall search "reconcilePath" --scope heimdall
heimdall doctor
heimdall daemon
```

最后一条命令会占用当前终端。常驻运行可以交给 macOS launchd 或 Linux systemd。服务应使用 Node 的绝对路径，并能找到 Python 3。已有常驻进程时，先通过进程管理器停止它再执行全量扫描。

<details>
<summary>可选的符号和关系提取</summary>

```bash
python3 -m venv ~/.heimdall/venv
~/.heimdall/venv/bin/pip install tree_sitter tree_sitter_python \
  tree_sitter_javascript tree_sitter_typescript tree_sitter_java
heimdall depth ~/AI/heimdall/bin/heimdall.js
```

深度依次为 `path`、`file`、`symbol`、`graph`。`max` 根据本机能力选择。缺少相应语言的语法包时按文件检索，Go 和 Rust 当前也按文件处理。

</details>

## 检索与可信度

SQLite 检索根据[术语表](bin/lib/query-expansion.mjs)组合动作、对象和英文限定词。例如“获取用户资料”可以找到 `fetchUserProfileById` 和 `get_user_info_by_id`，“Redis连接池”可以匹配 `RedisConnectionPool`。每次最多补充 20 个词形，复合词支持前缀匹配。已有索引可直接使用。未覆盖的领域术语仍建议补充具体英文关键词。

```bash
heimdall search "Redis连接池" --json
heimdall search "获取用户资料" --workspace --json
KB_QUERY_EXPANSION=0 heimdall search "获取用户资料" --json
```

只有扩展词命中时，JSON 的 `snippet` 可显示磁盘上的英文实现片段，判定仍为 `WEAK`。文件名和扩展词只影响排名，Memmy 前置 Hook 仍只接收 `STRONG`。

`--workspace` 只查当前 Git 工作区，包含已跟踪文件和未被 Git 忽略的新文件。工作区即时读取正文，遵守凭证及主仓库排除规则，跳过符号链接、二进制和超过 256 KiB 的文件。耗时随文件数增长。普通跨库检索沿用持久索引的排名，额外核对当前分支与主目录的差异和未跟踪文件。

| 标记 | 如何使用 |
|---|---|
| `STRONG` | 磁盘正文覆盖至少一半的有效查询词，可据此定位阅读。实现是否正确仍需测试。 |
| `WEAK` | 正文覆盖较少或无法核实，打开文件检查。 |
| `STALE` | 路径失效，跳过该结果。 |
| `NOPATH` | 没有文件锚点，常见于手工笔记。 |

```bash
heimdall insert --title "重试策略" \
  --body "重试前先核实上次操作的回执，避免重复提交。" \
  --keywords retry,idempotency
heimdall hint "$PWD/README.md"
heimdall verify --json
```

`hint` 提醒索引器重新检查文件。文件监听、编辑提示和定期审计由同一个 reconciler 处理。`doctor` 会检查检索链路和索引漂移。`verify --json` 列出漂移路径、排队数量、最早队列记录的等待时间，以及最近记录的审计和错误。服务升级后首次启动才会生成审计状态文件。

## Memmy 联动

在受监听的 Git 仓库或它的工作区内运行 `heimdall context "queryTokens"`。返回 JSON 中的 `repositoryId` 按主仓库路径计算，`results` 最多包含两个 `STRONG` 路径，可附行号。默认返回绝对路径。加上 `--relative` 仅将当前目录下的文件显示为 `./路径`，父目录和跨仓库结果仍为绝对路径。行号、排序和可信度保持不变，输出不包含源码。此入口使用 SQLite，需配合支持该命令的 Memmy Hook。编辑后，`hint --stdin` 只处理写入工具的输入字段和补丁文件头，在已配置的监听范围内排除目录、凭证和软链。

### 可选的离线向量检索

默认关闭。要求本机已有 Memmy 的 Transformers.js 依赖和 `Xenova/all-MiniLM-L6-v2` 量化模型。默认使用 `~/AI/memmy-agent` 和 `~/.memmy/memory-service/model-cache`，可通过 `HEIMDALL_MEMMY_ROOT` 和 `HEIMDALL_MODELS` 指定本机可信的绝对路径。

```bash
# 指定已进入 SQLite 文件索引的源码目录
heimdall vector-index ~/AI/heimdall/bin/lib
HEIMDALL_VECTOR=1 heimdall search "restore database backup" --json
```

重复构建会复用内容哈希未变的文件，并清理指定范围内已删除的条目。派生缓存位于 `~/.heimdall/code-minilm-q8-v1.db`，只保存路径、节点 ID、哈希和向量。摘要取文件路径及正文开头 1400 字节，最多读取 256 KiB 的源码文件。查询按文件融合词法与向量排名，仍用原查询复核正文。缺少缓存或模型时保留词法结果。Memmy 前置 Hook 默认禁用向量。详见[协作优化与验证计划](docs/context-routing-plan.md)。

### 按函数查代码

在已进入 SQLite 索引的源码目录上运行。无需另启服务。需要上面的本机模型，以及 `HEIMDALL_PYTHON` 或 `~/.heimdall/venv/bin/python3` 中的 Tree-sitter 和对应语言包。

```bash
heimdall vector-index ~/AI/heimdall/bin/lib --functions
heimdall search "按中文分词并对搜索结果打分" --functions --scope heimdall/bin/lib --json -n 3
heimdall search "queryTokens" --functions --scope heimdall/bin/lib
```

- `--functions` 使用独立缓存。MiniLM 是默认模型。建库和检索都加 `HEIMDALL_VECTOR_MODEL=bge-small-zh` 即可改用本机中文 BGE。也可为一次检索设置 `HEIMDALL_VECTOR=functions`。不加选项、未设置环境变量时仍走词法。显式 `--workspace` 是工作区文件搜索，不能和 `--functions` 同用。
- Tree-sitter 提取 JavaScript、TypeScript、Python、Java、Go 和 Rust 的命名函数与方法，实际覆盖取决于已安装的语言包。用拆分后的名称、文件名、相邻注释与函数开头最多 800 字节做嵌入。无函数或缺少对应语法包时保留文件级候选。构建输出中 `fileOnly` 包括 `unsupported`，`encoded` 和 `reusedVectors` 分别是新算和复用的向量数。
- 只读受监听且已入库的 UTF-8 源文件，排除凭证、软链、二进制和超过 256 KiB 的文件。缓存 `~/.heimdall/functions-*-q8-v1.db` 保存路径、节点 ID、名称、位置、哈希和向量，不保存源码正文。修改后重复建库，可复用内容未变的片段。只清理指定子树。构建失败保留上次已提交的缓存。
- 每个文件最多返回一个候选。函数位置经磁盘哈希复核后，JSON 提供 `symbol`、`line`、`endLine`。函数命中按函数内部的原查询词计算可信度。只有向量相似或英文扩展命中时仍需检查源码。缺少或失效的向量不阻塞词法检索。使用 `HEIMDALL_VECTOR_STRICT=1` 可让缺缓存或模型的评测报错。
- `heimdall context` 和 Memmy 前置 Hook 保持词法检索。当前数据支持人工按需查函数，尚不足以自动注入语义候选。评测口径见[协作优化与验证计划](docs/context-routing-plan.md)。

### 中文召回实验

可选使用 [Xenova/bge-small-zh-v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781) 的本地量化 ONNX。模型目录为 `~/.heimdall/models/Xenova/bge-small-zh-v1.5`，保留仓库内的配置、分词器及 `onnx/model_quantized.onnx` 相对路径。BGE 使用 CLS 池化，MiniLM 使用均值池化，二者独立缓存，检索和建库使用同一环境变量。

```bash
HEIMDALL_VECTOR_MODEL=bge-small-zh heimdall vector-index ~/AI/heimdall/bin/lib
HEIMDALL_VECTOR_MODEL=bge-small-zh HEIMDALL_VECTOR=1 heimdall search "主仓库与工作区的差异文件" --json
node scripts/eval-zh.mjs
```

评测脚本在临时 HOME 内只索引本仓库 bin/lib，逐次运行 [16 条中文查询](eval/context-zh.json)，比较词法、两种文件向量和两种函数向量，输出首位、前三、目标函数、强匹配和中位耗时。模型错误会终止评测。普通检索仍允许回退。

固定 `7046a69` 的源码和索引后，改进前后词法前三命中从 4/16 提高到 12/16，首位从 4/16 提高到 11/16，强匹配保持 1/16。对更新后的 bin/lib 重新建测试索引，词法、MiniLM 融合、BGE 融合分别有 12、12、10 条进入前三。这组查询用于开发调试，结果仅代表这个样本。

## 接入编程助手

可以直接调用 CLI，也可以在支持 MCP stdio 的客户端中注册以下服务。将示例中的两个绝对路径换成本机路径。

```json
{
  "mcpServers": {
    "heimdall": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/heimdall/bin/heimdall.js", "mcp"],
      "env": { "HEIMDALL_BACKEND": "sqlite" }
    }
  }
}
```

| 工具 | 参数与用途 |
|---|---|
| `kb_search` | 传入 `query`，可用 `n` 控制数量、`scope` 限制路径，传 `json: true` 获取 JSON 文本。 |
| `kb_insert` | 传入 `title`、`body` 和可选的逗号分隔 `keywords`，保存笔记。 |
| `kb_sync` | 请求索引收敛。常驻服务持锁时由它继续处理。 |

工作区识别使用调用进程的当前目录。需要指定工作区时，在相应目录运行 CLI。Claude Code 可以在 `~/.claude.json` 中注册 MCP，Codex 使用 `~/.codex/config.toml` 的配置格式。

## 备份与恢复演练

`~/.heimdall/journal.db` 保存文件状态和节点归属，`~/.graft/graft.db` 同时保存全文索引和手工笔记。重新扫描源码只能恢复文件相关内容。数据库以明文存储，凭证路径过滤无法识别源码中的所有硬编码密钥。

```bash
snapshot=$(heimdall backup) && heimdall restore "$snapshot" "$HOME/heimdall-restore-check"
```

备份使用 SQLite 在线备份接口并检查两库完整性，输出到 `~/.heimdall/backups/snapshot-*`。新版常驻进程在两批任务之间处理请求，服务停止时由 CLI 持锁执行。升级时请让常驻进程加载新版后再使用此命令。

恢复目标必须是全新目录，包含两份数据库。项目源码和 `config.json` 需另行保管。可在工作区之外用恢复副本查找一条已知笔记。

```bash
(
  cd "$HOME/heimdall-restore-check" || exit 1
  HOME="$PWD" HEIMDALL_BACKEND=sqlite GRAFT_DB="$PWD/.graft/graft.db" \
    heimdall search "重试策略"
)
```

## 开发与验证

日常集成分支为 `develop`。向 `develop`、`main` 推送或发起 PR 会在 Linux 和 macOS 上执行隔离回归。用 `heimdall version --json` 核对实际 CLI 根目录、包版本和 Git 提交。非 Git 安装的提交为 null。命令显示磁盘上的入口版本，常驻索引进程需要单独通过进程管理器重启并运行 `heimdall verify --json`。

联动检查可从 Memmy 仓库执行 `node scripts/eval-recall.mjs --heimdall /path/to/heimdall-worktree`。普通输入由 Memmy 本地筛选，明确的代码请求仍并行调用 `heimdall context`。用 `MEMMY_HEIMDALL=0` 可在客户端关闭代码联动。

| 模块 | 入口 |
|---|---|
| CLI 与 MCP | [cli-main.mjs](bin/lib/cli-main.mjs) · [mcp-server.mjs](bin/lib/mcp-server.mjs) |
| 增量索引 | [reconciler](bin/heimdall-reconciler.mjs) · [journal](bin/lib/journal.mjs) · [reconcile](bin/lib/reconcile.mjs) |
| 检索 | [SQLite 存储](bin/lib/kb-store.mjs) · [工作区查询](bin/lib/workspace-search.mjs) · [术语表](bin/lib/query-expansion.mjs) · [磁盘核实](bin/kb_search_verify.py) |
| 运维 | [备份与恢复](bin/lib/snapshot.mjs) · [维护手册](develop.md) |

```bash
npm run test:sqlite
node scripts/eval-context.mjs
node scripts/eval-search.mjs -v
KB_QUERY_EXPANSION=0 node scripts/eval-search.mjs -v
```

评测集使用维护者本机项目路径，换机器需要调整 [预期命中路径](eval/search-queries.json)。建议用同一份索引快照比较两次结果。可用 `KB_ARTIFACT_PENALTY` 调整测试和数据文件降权，默认值为 `0.3`，设为 `1` 关闭。正文权重 `KB_W_CONTENT` 默认为 `1`。

完整测试用 `npm test`，部分历史后端测试需要支持加载扩展的 Python SQLite 环境和 `sqlite-vec`。检查 TypeScript 扩展前运行 `npm ci --ignore-scripts`，再运行 `npm run typecheck`。

### 按需查看 CI 结果

在 GitHub Actions 选择「CI 只读分析」，保留默认选项手动运行。报告列出最近最多十次 `ci.yml` 运行的提交、状态和链接。结果显示在运行摘要中，`ci-snapshot` 工件默认保留七天。报告不读取代码正文或日志，不新建 Issue，不重跑失败任务。

只有手动勾选 `analyze` 才会启动额外的 Copilot 分析，该模式需要仓库配置 `COPILOT_GITHUB_TOKEN`，可能消耗模型额度。不要将个人令牌写进工作流。未配置时使用默认报告。

维护入口为 [ci-insights.md](.github/workflows/ci-insights.md)。使用 GitHub Agentic Workflows v1.4.8，运行 `node scripts/compile-insights.mjs` 重新生成并验证。编译器默认对两个辅助任务授予 OIDC 写权限，脚本将其收紧到 none，遇到未预期权限或检查失败时恢复原锁文件。直接运行 gh aw compile 会覆盖这一限制，提交前请用脚本重新生成。测试命令为 `node --test tests/ci-insights.test.mjs`。

## 来源与许可证

本项目基于 Arihant Deva 的 Heimdall 0.12.4 继续开发，由 [zhaomo08/heimdall](https://github.com/zhaomo08/heimdall) 独立维护。保留原始提交历史和版权声明。项目采用 [MIT 许可证](LICENSE)，`vendor/` 中的第三方组件遵循各自的许可证。
