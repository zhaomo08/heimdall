# Memmy 与 Heimdall 协作优化计划

## 0. 已核实的接口

- Heimdall 的 bin/lib/cli-main.mjs 中 runSearch 是 CLI 入口，bin/lib/workspace-search.mjs 中 checkout 和 workspaceSearch 分别识别 Git 工作区、读取当前文件。bin/lib/hints.mjs 的 ingestHints 是常驻和手动收敛共用的队列入口。
- Memmy 的 App/backend/src/adapters/outbound/skill-writer/templates/memmy-resume-hook.ts 生成三个客户端脚本。Memory/src/server/http.ts 的 turns/start 接受 layers、contextHints 和 contextBudget。Memory/src/service/session/session-turn-service.ts 的 startTurn 负责会话路由和归档关联。Memory/src/service/retrieval/indexed-candidate-pool.ts 过滤候选。
- 参照 Memmy 的 Memory/src/model/embedder.ts 使用本地特征提取模型。两库各自维护数据，跨进程只通过结构化查询协作。

## 1. 修正排序和编辑事件

沿用 tests/local-maintenance.test.mjs 的真实 worktree 场景。普通查询沿用跨库排序，映射并复核当前版本，补齐分支差异和未提交文件。术语表按查询意图降权，显式查表仍能定位。编辑事件解析工具输入，排除输出、目录、越界路径与凭证。保留删除和移动。验证直接 CLI 与工作区各 31 条，分开记录前三命中率与耗时。

## 2. 按任务选择记忆

沿用 Memmy 三端现有 start 和 complete 协议，承接词使用空层，保留 Stop 归档。按仓库身份补充检索提示，同一仓库的工作区继续隔离。过滤已失效本机技能；限制低相关代码任务的记忆。用隔离会话验证承接、新任务、手动恢复和技能可用性。

## 3. 按需检索代码

从三端共用模板启动本地 CLI，传递工作目录，控制超时、候选数和总上下文。只注入核实过的路径和定位信息。服务不可用时继续 Memmy 流程。使用临时 Hook 和假记忆服务，配合真实 Heimdall 验证去重、超时和三端输出。

## 4. 离线向量和反馈

按需建立独立可重建的向量索引，按内容变化复用，词法结果与向量结果按排名融合。验证模型无法加载、文件变化和作用域过滤。记录耗时、召回与后续使用信号，注入次数单独统计。仅在未参与调优的查询上确认有收益后考虑默认启用。

## 5. 验收与回退

执行两个分支的相关回归和端到端评测。保持用户已有索引、项目 ID 和记忆数据兼容。首次部署先升级检索端，再安装由新版 Memmy 生成的 Hook。异常时先关闭联动与向量选项，再恢复旧版程序。保留两库备份。

## 6. 复测与发布边界

- 从当前工作区运行 `node scripts/eval-context.mjs`，用 `HEIMDALL_EVAL_CLI` 指定旧版入口作为对照。31 条查询按预期文件进入前三计算，包含弱匹配。前置注入仅采用强匹配，两者应分开衡量。
- Memmy 分支 `feature/heimdall-context` 的 `App/backend/src/adapters/outbound/skill-writer/templates/tests/context-routing.test.ts` 使用临时 HTTP 服务验证三端生成脚本。设置 `TEST_HEIMDALL_BIN` 和 `TEST_HEIMDALL_ROOT` 后还会调用真实 CLI。用 `Memory/tests/service/retrieval/context-routing.test.ts` 验证仓库标识、技能过滤、去重和预算。保留原有手动恢复与 Stop 回归测试。
- 仅在隔离的测试 HOME 中将本仓库的 `bin/lib` 设为唯一文件级索引根。先设置指向真实可用路径的 `HEIMDALL_MODELS` 和 `HEIMDALL_MEMMY_ROOT`，再执行以下命令。全量重建只针对临时测试数据。

```bash
node bin/heimdall.js daemon --once --scan
node bin/heimdall.js vector-index bin/lib
node bin/heimdall.js vector-index bin/lib
node scripts/eval-vector.mjs
```

三次新建测试索引均生成 28 个文件向量，重复执行复用全部 28 个。8 条独立查询的前三命中均为 3 条，未观察到向量增益。确认模型缺失时保留词法结果。默认不为日常索引创建向量缓存。

发布时应先验证已安装 CLI 的 `context` 命令，再刷新 Memmy 原有三端 Hook。可用 `MEMMY_HEIMDALL=0` 关闭联动。若开启匿名本地统计，仅以完整路径在回复中出现作为引用信号，不据此认定文件已被读取。当前分支测试不会改写已安装的程序或注册表。

## 7. 函数级检索验收（2026-12-26）

使用同一份 bin/lib 和隔离索引。以下命令需要本机 MiniLM、BGE、Tree-sitter 及 JavaScript 和 Python 语法包。日常检索不需要运行评测。

```bash
node scripts/eval-zh.mjs
node scripts/eval-zh.mjs --symbols
node scripts/eval-zh.mjs --symbols --holdout
```

`--symbols` 使用已有的符号级词法索引作对照。下表统计前三中出现预期文件的题数，以及该文件返回的符号名符合标注的题数。开发集使用 [16 条中文问题](../eval/context-zh.json) 和[目标函数](../eval/function-targets.json)。另有 [12 条独立问题](../eval/functions-holdout.json)，应在排序规则确定后再运行。两组都只覆盖当前仓库，不能推算全部项目的效果。

| 模式 | 开发集文件 / 函数命中 | 独立集文件 / 函数命中 | 独立集中位耗时 |
|---|---|---|---:|
| 词法 | 12 / 0 | 6 / 0 | 158 ms |
| MiniLM 文件 | 12 / 0 | 6 / 0 | 281 ms |
| BGE 文件 | 10 / 0 | 6 / 0 | 272.5 ms |
| MiniLM 函数 | 13 / 8 | 6 / 2 | 266.5 ms |
| BGE 函数 | 14 / 10 | 7 / 1 | 260 ms |

两种函数方案在独立集都没有产生目标文件的 STRONG 命中。文件入围、符号选对、正文强匹配三个指标分别看待。保留默认词法和现有前置预算。若以后据此修改排序，应补充新的独立样本。
