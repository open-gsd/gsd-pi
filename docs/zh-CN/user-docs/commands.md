# 命令参考

## 会话命令

| 命令 | 说明 |
|------|------|
| `/gsd` | Step mode：一次执行一个工作单元，并在每步之间暂停 |
| `/gsd next` | 显式 Step mode（与 `/gsd` 相同） |
| `/gsd auto` | 自动模式：research、plan、execute、commit，然后重复 |
| `/gsd auto --resume-wedge <id>` | 恢复当前 open liveness wedge；只有最初触发它的守卫已解除阻塞，自动模式才会重新进入 |
| `/gsd quick` | 在不经过完整 planning 开销的情况下，执行一个带 GSD 保证的 quick task（原子提交、状态跟踪） |
| `/gsd stop` | 优雅地停止自动模式 |
| `/gsd pause` | 暂停自动模式（保留状态，可用 `/gsd auto` 恢复） |
| `/gsd steer` | 在执行过程中强制修改 plan 文档 |
| `/gsd discuss` | 讨论架构和决策（需先用 `/gsd stop` 停止自动模式） |
| `/gsd status` | 进度仪表板 |
| `/gsd widget` | 循环切换仪表板组件：full / small / min / off |
| `/gsd queue` | 给未来 milestones 排队和重排（自动模式中也安全） |
| `/gsd capture` | 随手记录一个想法，不打断当前流程（自动模式中可用） |
| `/gsd triage` | 手动触发待处理 captures 的 triage |
| `/gsd debug` | 创建并检查持久化的 /gsd debug 会话 |
| `/gsd debug list` | 列出已持久化的 debug 会话 |
| `/gsd debug status <slug>` | 查看指定 debug 会话 slug 的状态 |
| `/gsd debug continue <slug>` | 恢复一个已有的 debug 会话 slug |
| `/gsd debug --diagnose` | 检查 malformed artifacts 与会话健康（`--diagnose [<slug> \| <issue text>]`） |
| `/gsd dispatch` | 直接派发一个指定阶段（research、plan、execute、complete、validate、reassess、uat、replan） |
| `/gsd history` | 查看执行历史（支持 `--cost`、`--phase`、`--model` 过滤） |
| `/gsd forensics` | 全访问 GSD 调试器：用于分析自动模式失败，支持结构化异常检测、单元追踪和 LLM 引导的根因分析 |
| `/gsd cleanup` | 清理 GSD 状态文件和过期 worktrees |
| `/gsd visualize` | 打开工作流可视化器（进度、时间线、依赖、指标、健康、agent、变更、知识、记忆、捕获、导出） |
| `/gsd brief <mode> [topic] [--slides]` | 生成自包含的可视化 HTML 简报。模式：`diagram`、`plan`、`diff`、`recap`、`table`、`slides`。 |
| `/gsd export --html` | 为当前或已完成的 milestone 生成自包含 HTML 报告 |
| `/gsd export --html --all` | 一次性为所有 milestones 生成回顾报告 |
| `/gsd update` | 在会话内更新 GSD |
| `/gsd knowledge` | 添加持久化项目知识。Rules、patterns 和 lessons 都作为带 K/P/L 编号的 memories 保存；每次捕获后以及重建时，`KNOWLEDGE.md` 会从数据库重新渲染。 |
| `/gsd fast` | 显示或保存 service tier 偏好。此版本会忽略已保存的设置 |
| `/gsd rate` | 评价上一个单元所用模型层级（over / ok / under）或重置路由历史（reset），帮助改进自适应路由 |
| `/gsd changelog` | 查看分类后的发行说明 |
| `/gsd logs` | 浏览活动日志、调试日志、执行输出日志和指标 |
| `/gsd remote` | 控制远程自动模式 |
| `/gsd help` | 查看所有 GSD 子命令的分类参考及说明 |

从 1.23.0 升级前，请先完成正在进行的 quick task。升级后请重启所有会话，因为旧会话仍可能合并正在执行的任务。

崩溃后，GSD 不会自动合并 quick task 分支。确认原会话已停止后，在任务所在的工作目录中选择一种操作：

- 如果 GSD 给出 `gsd --session "<会话文件>"`，可以用它恢复原会话。
- 在 `/gsd` 中选择 **Merge quick task**，或运行 `gsd headless cleanup quick` 合并已提交的工作。合并受阻时，无头命令返回 `10`。如果发生冲突，先解决冲突并提交，再删除 quick 分支，之后才能开始下一项任务。
- 如果无头进程被终止，任务尚无提交或摘要，可用原来的参数和描述重试，例如 `gsd headless quick --resume-task 3 --validate "fix login"`。正常报错退出的任务不能这样重试。请使用原机器、工作树、分支、提交和任务目录。隔离任务的原分支也不能移动。先检查并另存未提交的修改，保持 HEAD 不变。不要同时恢复原会话和重试。

## Visual Briefs

`/gsd brief` 会让 agent 收集必要的证据，并生成一个响应式的自包含 HTML 文件，用于可视化审查、规划、回顾或演示。用法：

```text
/gsd brief <diagram|plan|diff|recap|table|slides> [topic] [--slides]
```

模式说明：

| 模式 | 适用场景 |
|------|----------|
| `diagram` | 系统架构、流程、状态、数据或过程图。若第一个参数不是已知模式，GSD 会将整个输入作为图表主题处理。 |
| `plan` | 可视化实现计划，包含范围、可能涉及的文件、边缘情况、风险和测试要点。 |
| `diff` | 对当前已暂存和未暂存的变更进行可视化审查。若未提供主题，默认审查当前仓库变更。 |
| `recap` | 用于上下文切换的项目概览。若未提供主题，默认回顾当前项目。 |
| `table` | 以可读的 HTML 表格形式呈现密集的对比、审计、矩阵或状态报告。 |
| `slides` | 生成简洁的可视化幻灯片。对其他模式加上 `--slides` 标志也会请求生成幻灯片输出。 |

生成的文件保存在 GSD agent 目录的 `diagrams/` 文件夹下，文件名采用描述性的 kebab-case `.html` 格式。文件为完全自包含的 HTML（内嵌 CSS，使用少量 JavaScript）；图表模式可能使用 Mermaid 等 CDN 库，但即使 CDN 加载失败，也需保留有用的文字内容。

文件写入后，GSD 会尝试使用本地平台命令打开浏览器（macOS 使用 `open`，Linux 使用 `xdg-open`，Windows 使用 `cmd /c start`）。若浏览器无法打开或失败，命令会输出文件的绝对路径。

## 配置与诊断

| 命令 | 说明 |
|------|------|
| `/gsd prefs` | 模型选择、超时和预算上限 |
| `/gsd mode` | 切换工作流模式（solo / team），同时应用与 milestone ID、git 提交行为和文档相关的协调默认值 |
| `/gsd config` | （已弃用）设置工具 API key —— 请改用 `/gsd keys`（工具 key）或 `/gsd setup`（provider 配置向导） |
| `/gsd keys` | API key 管理器：列出、添加、移除、测试、轮换、doctor |
| `/gsd attention` | 在终端查看阻塞项、暂停和待答问题，不会处理这些事项。数据库不可用不代表没有问题。 |
| `/configs` | 查看发现的 MCP 服务器，包括用户和项目 `.codex/config.toml` 中的 `mcp_servers`。报告不显示网址和命令参数。 |
| `/gsd doctor` | 检查项目健康状况。若报告 `slice_copy_under_milestone_name`，请[核对旧副本](./troubleshooting.md#升级后提示已移动-slice-文件)。计划目录迁移卡住时，常规修复会暂停，请先预览救援方案。 |
| `/gsd doctor rescue` | [预览计划文件修复](./troubleshooting.md#计划文件迁移中断)，同意后运行输出中的确认命令。 |
| `/gsd doctor resolve-evidence` | 按 Doctor 给出的证据 ID、操作和确认参数处理保留的文件。 |
| `/gsd inspect` | 查看打开数据库后的版本、记录数、最近的决策和需求。 |
| `/gsd init` | 项目初始化向导：检测、配置并 bootstrap `.gsd/` |
| `/gsd setup` | 查看全局 setup 状态和配置 |
| `/gsd skill-health` | 技能生命周期仪表板：使用统计、成功率、token 趋势、过期告警 |
| `/gsd skill-health <name>` | 查看某个 skill 的详细信息 |
| `/gsd skill-health --declining` | 只显示被标记为表现下降的 skills |
| `/gsd skill-health --stale N` | 显示 N 天以上未使用的 skills |
| `/gsd hooks` | 查看已配置的 post-unit 和 pre-dispatch hooks |
| `/gsd run-hook` | 手动触发一个指定 hook |
| `/gsd migrate` | 将 v1 的 `.planning` 目录迁移到 `.gsd` 格式 |
| `/gsd recover` | 预览一次显式的旧版 markdown 导入，然后复制完整的批准命令，保留哈希和所有 `--choice` 选项 |
| `/gsd recover <recoveryActionId>` | 提供修复说明和验证证据后，恢复一个已修复的 Task recovery abort 或 remediation |
| `/gsd rebuild markdown` | 用数据库重建 Markdown，不导入文件中的修改。另行保留已编辑的生成文件。 |
| `/gsd db bind` | 原工作目录已移动或删除时，将项目数据库绑定到当前工作目录。 |
| `/gsd db start-empty` | 仅在出现 `authority-missing` 且确定要放弃旧记录时使用。从空数据库开始，不导入文件。 |
| `/gsd db adopt` | 预览旧数据库中缺失的生命周期记录。先停止自动模式，加 `--apply` 会先备份，再补齐记录。 |
| `/gsd db restore-backup` | 列出升级前的数据库副本及版本。替换数据库前请[核对恢复步骤](./troubleshooting.md#升级后恢复数据库)。 |
| `/gsd db prune-quarantine` | 先停止自动模式，列出 `.gsd/quarantine/projections/` 中的副本。保存需要的修改后，加 `--apply` 可永久删除这些副本。 |

两种 `/gsd recover` 形式用于不同的恢复域。无参数形式（及其 `--preview`、`--application` 等选项）仅用于基于证据绑定的旧版 markdown/数据库导入流程。当自动模式报告 terminal Task recovery abort，或 settled Task 带有当前 `remediate` Recovery Action 时，请先修复底层缺陷，再运行 `/gsd recover <recoveryActionId>`。GSD 会检查该操作是否仍符合恢复条件，并提示输入非空的修复说明和具体的验证证据；命令只授权一次新的、与原 lineage 关联的重试，并不会自行执行该重试，因此命令成功后还必须重新运行 `/gsd auto`。过期操作、重复授权、存在 open blocker，或已被后续 Attempt 取代的操作仍会被拒绝。

## Milestone 管理

| 命令 | 说明 |
|------|------|
| `/gsd new-milestone` | 创建一个新的 milestone |
| `/gsd skip` | 阻止某个工作单元被自动模式派发 |
| `/gsd undo` | 回退上一个已完成单元 |
| `/gsd undo-task` | 通过 canonical DB recovery authority 重新打开 terminal task，然后刷新投影 |
| `/gsd reset-slice` | 完整安全语义见英文 [Lifecycle safety](../../user-docs/commands.md#lifecycle-safety) |
| `/gsd park` | Park 一个 milestone，不删除，只跳过 |
| `/gsd unpark` | 重新激活一个已 park 的 milestone |
| Discard milestone | 在 `/gsd` 向导的 “Milestone actions” → “Discard” 中可用 |

## 额外的 Prompt 驱动 Workflows

这些顶层命令是原生 GSD workflows，会针对 milestone、slice 和 `.gsd/` 模型派发专用 prompt。完整的动态命令列表可查看 `/gsd help full`。

| 命令 | 说明 |
|------|------|
| `/gsd explore` | 以苏格拉底式提问梳理想法，然后再决定是否进入 backlog、knowledge、research、spike、sketch 或 milestone |
| `/gsd spike` | 通过一次性实验验证想法；支持 `--quick`、`--text` 和 frontier 模式 |
| `/gsd sketch` | 用一次性 HTML mockup 探索 UI / 设计方向 |
| `/gsd map-codebase` | 在 `.gsd/codebase/` 下生成结构化代码库参考文档 |
| `/gsd docs-update` | 根据当前代码生成、更新或校验项目文档 |
| `/gsd graphify` | 构建、查询、检查或 diff `.gsd/knowledge/` 知识图谱 |
| `/gsd stats` | 显示项目统计、milestone 状态、git 指标和时间线 |
| `/gsd progress` | 总结最近工作与下一步；可用 `--next` 或 `--do "..."` 路由动作 |
| `/gsd health` | 检查 `.gsd/` 完整性；支持 `--repair` 和 `--context` |
| `/gsd surface` | 管理当前会话 surfaced skills 和 extensions |
| `/gsd code-review` | 审查已变更源码的 bug、安全性和质量问题 |
| `/gsd review` | 从多个 reviewer 视角 peer-review 最近工作 |
| `/gsd audit-milestone` | 校验 milestone 是否满足完成定义 |
| `/gsd audit-uat` | 审计未完成的 UAT / verification 项 |
| `/gsd audit-fix` | 分类并修复 audit findings |
| `/gsd ui-review` | 对前端工作执行六维视觉审计 |
| `/gsd secure-phase` | 校验已完成工作的威胁缓解措施 |
| `/gsd validate-phase` | 审计并补齐验证或测试覆盖缺口 |
| `/gsd verify-work` | 对已构建功能执行对话式 UAT |
| `/gsd plan-review-convergence` | 通过多轮 review 推动 plan 收敛 |
| `/gsd discuss-phase` | 通过自适应提问收集 milestone 或 slice 上下文 |
| `/gsd plan-phase` | 创建带验证闭环的详细 slice plan |
| `/gsd execute-phase` | 执行 slice tasks，支持 wave 化 |
| `/gsd spec-phase` | 澄清 milestone 要交付什么，并评估歧义 |
| `/gsd mvp-phase` | 将 milestone 规划成一个垂直 MVP slice |
| `/gsd ui-phase` | 为前端 milestone 生成 `UI-SPEC` |
| `/gsd ai-integration-phase` | 为 AI milestone 生成 `AI-SPEC` |
| `/gsd ultraplan-phase` | 执行 extended-reasoning plan、review，然后 import |
| `/gsd autonomous` | 持续推进剩余 lifecycle work |
| `/gsd pause-work` | 暂停中途工作时创建上下文交接 |
| `/gsd resume-work` | 通过完整上下文恢复工作 |
| `/gsd manager` | 用 command-center workflow 管理多个 milestones |
| `/gsd phase` | 管理 milestone 队列顺序 |
| `/gsd thread` | 管理跨会话持久上下文 threads |
| `/gsd workstreams` | 将 workstream 动作路由到 `/gsd parallel` |
| `/gsd workspace` | 将 workspace 动作路由到 `/gsd worktree` |
| `/gsd milestone-summary` | 生成项目或 milestone onboarding summary |
| `/gsd review-backlog` | 审查并提升 backlog items |
| `/gsd inbox` | 根据项目约定 triage GitHub issues 和 PRs |
| `/gsd import` | 带冲突检测地导入外部 plans |
| `/gsd ingest-docs` | 从 ADR、PRD、spec 或 docs bootstrap / merge `.gsd/` 状态 |
| `/gsd profile-user` | 生成并持久化 developer behavior profile |
| `/gsd settings` | 配置 workflow toggles 和 model profile |
| `/gsd ns-context`、`/gsd ns-ideate`、`/gsd ns-manage`、`/gsd ns-project`、`/gsd ns-review`、`/gsd ns-workflow` | 旧命令集中的 namespace grouping 名称；由于 GSD 使用扁平命令列表，它们都会重定向到 `/gsd help` |

## 并行编排

| 命令 | 说明 |
|------|------|
| `/gsd parallel start` | 分析可并行性、确认后启动 workers |
| `/gsd parallel status` | 显示所有 workers 的状态、进度和成本 |
| `/gsd parallel stop [MID]` | 停止所有 workers，或停止某个指定 milestone 的 worker |
| `/gsd parallel pause [MID]` | 暂停所有 workers，或暂停某个指定 worker |
| `/gsd parallel resume [MID]` | 恢复已暂停的 workers |
| `/gsd parallel merge [MID]` | 把已完成的 milestones 合并回 main |

完整文档见 [并行编排](./parallel-orchestration.md)。

## Workflow Templates

| 命令 | 说明 |
|------|------|
| `/gsd start` | 启动一个 workflow template（bugfix、spike、feature、hotfix、refactor、security-audit、dep-upgrade、full-project） |
| `/gsd start resume` | 恢复一个进行中的 workflow |
| `/gsd templates` | 列出可用 workflow templates |
| `/gsd templates info <name>` | 查看某个 template 的详细信息 |

## 自定义 Workflows

| 命令 | 说明 |
|------|------|
| `/gsd workflow new` | 创建一个新的 workflow definition（通过 skill） |
| `/gsd workflow run <name> [k=v]` | 运行 YAML 工作流。Markdown 插件请用 `/gsd workflow <name>`。 |
| `/gsd workflow list` | 列出 workflow runs |
| `/gsd workflow validate <name>` | 校验一个 workflow YAML definition |
| `/gsd workflow pause` | 暂停自定义 workflow 的自动模式 |
| `/gsd workflow resume` | 恢复已暂停的自定义 workflow 自动模式 |
| `/gsd workflow resume <name>/<timestamp>` | 按 `/gsd workflow list` 显示的名称和时间戳恢复一次 YAML 运行（崩溃后同样适用） |
| `/gsd workflow approve <name>/<timestamp> <step>` | 批准一个暂停等待人工审核的步骤（`human-review` 或 `prompt-verify`），之后再恢复该运行 |

## 扩展

| 命令 | 说明 |
|------|------|
| `/gsd extensions list` | 列出所有扩展及其状态 |
| `/gsd extensions enable <id>` | 启用一个被禁用的扩展 |
| `/gsd extensions disable <id>` | 禁用一个扩展 |
| `/gsd extensions info <id>` | 查看扩展详情 |

Mac 桌面工具需要本机交互式终端。无头模式、RPC、打印模式和子进程无法使用这些工具。

## cmux 集成

| 命令 | 说明 |
|------|------|
| `/gsd cmux status` | 显示 cmux 检测结果、prefs 和能力 |
| `/gsd cmux on` | 启用 cmux 集成 |
| `/gsd cmux off` | 禁用 cmux 集成 |
| `/gsd cmux notifications on/off` | 切换 cmux 桌面通知 |
| `/gsd cmux sidebar on/off` | 切换 cmux 侧边栏元数据 |
| `/gsd cmux splits on/off` | 切换 cmux subagent 可视化分屏 |
| `/gsd cmux vault on/off` | 切换 Vault 元数据和会话登记，默认关闭。 |
| `/gsd cmux resume on/off` | 单独允许 cmux 自动恢复原会话，默认关闭。 |

设置 Vault 需要先在 cmux 中登记。自动恢复会使用原会话文件、会话 ID 和工作目录，请保留原文件和路径。

## GitHub Sync

| 命令 | 说明 |
|------|------|
| `/github-sync bootstrap` | 初始配置：根据当前 `.gsd/` 状态创建 GitHub Milestones、Issues 和 draft PRs |
| `/github-sync status` | 显示同步映射数量（milestones、slices、tasks） |

在偏好设置里启用 `github.enabled: true`。要求已安装并认证 `gh` CLI。同步映射会保存在 `.gsd/github-sync.json`。

## Git 命令

| 命令 | 说明 |
|------|------|
| `/worktree`（`/wt`） | Git worktree 生命周期管理：create、switch、merge、remove |

## 会话管理

| 命令 | 说明 |
|------|------|
| `/clear` | 启动一个新会话（`/new` 的别名） |
| `/exit` | 优雅退出，会在退出前保存会话状态 |
| `/kill` | 立即终止 GSD 进程 |
| `/model` | 切换当前 active model |
| `/login` | 登录一个 LLM provider |
| `/thinking` | 在会话中切换 thinking level |
| `/voice` | 切换实时语音转文字（macOS、Linux） |

## 键盘快捷键

| 快捷键 | 动作 |
|--------|------|
| `Ctrl+Alt+G` | 切换 dashboard overlay |
| `Ctrl+Alt+V` | 切换语音转录 |
| `Ctrl+Alt+B` | 显示后台 shell 进程 |
| `Ctrl+V` / `Alt+V` | 从剪贴板粘贴图片（截图 → vision 输入） |
| `Escape` | 暂停自动模式（保留对话） |

> **注意：** 在不支持 Kitty keyboard protocol 的终端中（如 macOS Terminal.app、JetBrains IDEs），界面会显示 slash-command 形式的回退命令，而不是 `Ctrl+Alt` 快捷键。
>
> **提示：** 如果 `Ctrl+V` 被终端拦截（例如 Warp），可改用 `Alt+V` 粘贴剪贴板图片。

## CLI 参数

| 参数 | 说明 |
|------|------|
| `gsd` | 启动新的交互式会话 |
| `gsd --continue`（`-c`） | 恢复当前目录最近一次会话 |
| `gsd --session <path\|id>` | 恢复指定的 session 文件或 session ID |
| `gsd --session-dir <dir>` | 使用自定义目录存储和查找 sessions |
| `gsd --model <id>` | 仅为当前会话指定模型，不改变已保存的默认设置 |
| `gsd --thinking <level>` | 仅为当前会话指定 thinking level，不改变已保存的默认设置。有效值为 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。Claude Code 的 Opus 5.6 和 Sonnet 5.6 会把 `off` 按 `low` 处理。 |
| `gsd --print "msg"`（`-p`） | 单次 prompt 模式（无 TUI） |
| `gsd --mode <text\|json\|rpc\|mcp>` | 非交互使用时的输出模式 |
| `gsd --list-models [search]` | 列出可用模型并退出 |
| `gsd --web [path]` | 启动基于浏览器的 Web 界面（可选项目路径） |
| `gsd --worktree`（`-w`）[name] | 在 git worktree 中启动会话（未指定时自动生成名称） |
| `gsd --no-session` | 禁用会话持久化 |
| `gsd --extension <path>` | 加载一个额外扩展（可重复） |
| `gsd --append-system-prompt <text>` | 向 system prompt 末尾追加文本 |
| `gsd --tools <list>` | 用逗号分隔的 GSD 工具名称，适用于终端界面以及打印、JSON、RPC 和 MCP 模式。空列表表示不选择任何 GSD 工具。省略此参数或在列表中加入 `*` 即可使用默认工具。 |
| `gsd --version`（`-v`） | 输出版本并退出 |
| `gsd --help`（`-h`） | 输出帮助并退出 |
| `gsd sessions` | 交互式会话选择器：列出当前目录所有保存的会话并选择一个恢复 |
| `gsd --debug` | 启用结构化 JSONL 诊断日志，用于排查 dispatch 和 state 问题 |
| `gsd config` | 配置搜索和文档工具所需的全局 API keys（保存到 `~/.gsd/agent/auth.json`，对所有项目生效）。见 [Global API Keys](./configuration.md#global-api-keys-gsd-config)。 |
| `gsd update` | 更新到最新版本 |
| `gsd headless new-milestone` | 根据上下文文件创建新的 milestone（headless，无需 TUI） |
| `gsd read snapshot --json --project <path>` | 读取数据库快照，含 `data.authority.schemaVersion`。没有数据库时不会改读 Markdown。 |

`--tools` 列表只限制提供给模型的 GSD 工具。它不适用于 RPC 宿主命令、提供商内置的搜索功能或外部 CLI 提供商。如果列表中的工具启动了另一个 GSD 进程或子代理，该进程或子代理会使用自己的设置。

## Headless 模式

用 `gsd headless` 可在没有 TUI 的情况下执行命令。`status` 和 `auto` 等会话命令会启动 RPC 子进程。`migrate`、`query`、`discard-milestone`、`recover`、`doctor` 和 `doctor rescue` 这六个直接执行的命令不使用会话计时器，也不检查模型。请查看这些命令各自的输出和退出码。

```bash
# 运行自动模式（默认）
gsd headless

# 运行一个单元
gsd headless next

# 获取 JSON 快照，无需模型会话
gsd headless query

# 用于 CI 的超时参数
gsd headless --timeout 600000 auto

# 从 gsd --list-models 中选择可用的模型 ID
gsd headless auto --model claude-code/claude-sonnet-5-6 --thinking medium

# 强制指定一个 phase
gsd headless dispatch plan

# 根据上下文文件创建新 milestone，并启动自动模式
# （文件夹中已有 brief 文件时，它不再是新的空文件夹，因此需要 --approve。
# 此参数表示本次运行信任整个项目，包括其设置和扩展）
gsd --approve headless new-milestone --context brief.md --auto

# 用内联文本创建 milestone
gsd headless new-milestone --context-text "Build a REST API with auth"

# 从 stdin 管道输入上下文
echo "Build a CLI tool" | gsd headless new-milestone --context -
```

| 参数 | 说明 |
|------|------|
| `--timeout N` | 每次尝试的时限，单位为毫秒。若 GSD 在崩溃后重启，计时会重新开始。设为 `0` 可取消时限。多数会话默认 `300000` 毫秒（5 分钟）。`auto` 仅在明确设置时才限制每次尝试的时长。`new-milestone` 的创建阶段默认 `600000` 毫秒（10 分钟），即使传入 `300000` 也按 10 分钟处理。 |
| `--max-restarts N` | 崩溃时自动重启并指数退避（默认 3）。设为 0 可关闭 |
| `--json` | 以 JSONL 形式把所有事件流式输出到 stdout |
| `--model ID` | 指定 headless 会话使用的模型。如果找不到指定模型，GSD 会在发送提示前退出，退出码为 `1`。 |
| `--thinking LEVEL` | 覆盖 headless 会话的 thinking level。有效值：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` |
| `--context <file>` | 给 `new-milestone` 提供上下文文件（用 `-` 表示 stdin） |
| `--context-text <text>` | 给 `new-milestone` 提供内联上下文文本 |
| `--auto` | 使用 `new-milestone --auto` 时，每次尝试的时限只适用于创建 milestone 的阶段。进入自动模式后，即使明确设置了 `--timeout`，GSD 也会取消该时限。每个单元仍有自己的时限。 |

**会话退出码：** `0` 表示完成，`1` 表示拒绝执行、出错或超时，`10` 表示阻塞，`11` 表示取消。使用 `--json` 或 `--output-format stream-json` 时，请读取会话事件流末尾 `headless_result` 的 `status` 和 `exitCode`。反复没有进展时，`no-work-deterministic` 会以 `1` 退出，避免自动重启循环。

任何 `/gsd` 子命令都可以作为位置参数使用，例如：`gsd headless status`、`gsd headless doctor`、`gsd headless dispatch execute` 等。

`next` 和 `quick` 不会仅因 15 秒没有输出而结束，每次尝试的时限仍然有效。

- `gsd headless recover` 会先预览旧版 Markdown 导入。核对后复制完整的批准命令，保留 `--preview` 和所有 `--choice` 选项。它不能恢复指定的任务。
- `gsd headless discard-milestone M015 --orphan-only` 只删除未使用且没有生命周期记录的数据库预留项。已有生命周期记录的 milestone 请用 `/gsd discard <milestone-id>` 取消并保留历史。

### `gsd headless query`

返回一个 JSON 项目快照，无需模型会话或 RPC 子进程。此命令会打开数据库，请在[升级前备份项目](./troubleshooting.md#从-1230-升级到-1240)。
如果数据库版本高于当前 GSD 支持的版本，`query` 会向标准错误输出原因，并以 `1` 退出。

```bash
gsd headless query | jq '.state.phase'
# "executing"

gsd headless query | jq '.next'
# {"action":"dispatch","unitType":"execute-task","unitId":"M001/S01/T03"}

gsd headless query | jq '.cost.total'
# 4.25
```

**输出结构：**

```json
{
  "state": {
    "phase": "executing",
    "activeMilestone": { "id": "M001", "title": "..." },
    "activeSlice": { "id": "S01", "title": "..." },
    "activeTask": { "id": "T01", "title": "..." },
    "registry": [{ "id": "M001", "status": "active" }, ...],
    "progress": { "milestones": { "done": 0, "total": 2 }, "slices": { "done": 1, "total": 3 } },
    "blockers": []
  },
  "next": {
    "action": "dispatch",
    "unitType": "execute-task",
    "unitId": "M001/S01/T01"
  },
  "cost": {
    "workers": [{ "milestoneId": "M001", "cost": 1.50, "state": "running", ... }],
    "total": 1.50
  }
}
```

<a id="mcp-server-mode"></a>

## MCP Server 模式

`gsd --mode mcp` 会通过 stdin/stdout 将 GSD 作为一个 [Model Context Protocol](https://modelcontextprotocol.io) server 运行。默认情况下，Claude Desktop、VS Code Copilot 等 MCP 客户端可以使用所有已注册的 GSD 工具。

```bash
# 以 MCP server 模式启动 GSD
gsd --mode mcp
```

使用 `gsd --mode mcp --tools read,gsd_query` 后，`tools/list` 和 `tools/call` 只能列出和调用这两个工具。列表同时适用于会话工具和工作流适配器工具。`gsd_execute` 启动的独立 GSD 进程使用自己的工具设置。服务会一直运行，直到底层连接关闭。

MCP 模式也会暴露供 headless 和 MCP 客户端使用的 GSD workflow adapter 工具：

- 会话控制工具：`gsd_execute`、`gsd_status`、`gsd_result`、`gsd_cancel`、`gsd_resolve_blocker`
- 项目状态和只读工具：`gsd_query`、`gsd_progress`、`gsd_roadmap`、`gsd_history`、`gsd_doctor`、`gsd_captures`、`gsd_knowledge`、`gsd_graph`
- 交互式表单工具：`ask_user_questions`

运行自动模式时，先用绝对路径 `projectDir` 调用 `gsd_execute`。它会返回 `sessionId`；之后用这个 `sessionId` 轮询 `gsd_status`，直到运行结束，再调用 `gsd_result` 获取累积输出，或调用 `gsd_cancel` 停止运行。如果客户端丢失了 `sessionId`，`gsd_status` 可以回退到 `projectDir`；只有当这个 MCP server 只跟踪一个会话时，才可以同时省略这两个字段。项目只读工具不需要活跃会话；当前数据库与 projection 的读取规则请以[英文命令文档](../../user-docs/commands.md#mcp-server-mode)为准。

## 会话内更新

`/gsd update` 会检查 npm 上是否有更新版本，并在不离开当前会话的情况下完成安装。

```bash
/gsd update
# Current version: 1.2.0
# Checking npm registry...
# Updated to 1.3.0. Restart GSD to use the new version.
```

如果已经是最新版本，它会给出提示且不做任何操作。

内置 model 目录随每个 GSD 版本一同发布。运行 `gsd update`（或 `/gsd update`）以获取最新的内置目录，或在 `~/.gsd/agent/models.json` 中手动添加自定义 models，请参阅[更新 Model 目录](./custom-models.md#updating-the-model-catalog)。`/gsd update --models` 不再单独下载目录文件。

## 导出

`/gsd export` 用于导出 milestone 工作报告。

```bash
# 为当前 active milestone 生成 HTML 报告
/gsd export --html

# 一次性为所有 milestones 生成回顾报告
/gsd export --html --all
```

报告会保存到 `.gsd/reports/`，并生成一个可浏览的 `index.html`，链接到所有已生成的快照。存在记忆条目时，每个报告都会在 Knowledge 区域包含活跃记忆列表。
