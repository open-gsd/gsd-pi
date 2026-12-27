# 自动模式

自动模式是 GSD 的自主执行引擎。运行 `/gsd auto`，然后离开；回来时你会看到已经构建好的软件，以及干净的 git 历史。

## 工作原理

自动模式本质上是一个**由项目根目录 SQLite 数据库驱动的状态机**。它会从权威数据库状态中确定下一个工作单元，创建一个新的 agent 会话，把所有相关上下文预先内联到一个聚焦 prompt 中，再让 LLM 执行。LLM 完成后，自动模式会把结果持久化到数据库，刷新 `STATE.md` 等 markdown 投影，并派发下一个工作单元。

### 执行循环

每个 slice 都会自动经历以下阶段：

```text
Plan (with integrated research) → Execute (per task) → Complete → Reassess Roadmap → Next Slice
                                                                                      ↓ (all slices done)
                                                                      UAT PASS → Validate Milestone → Complete Milestone
```

- **Plan**：巡检代码库、研究相关文档，把 slice 分解成带 must-have 的 task
- **Execute**：在新的上下文窗口中逐个执行 task
- **Complete**：写 summary、UAT 脚本、标记 roadmap、提交代码
- **Reassess**：检查 roadmap 是否仍然合理
- **Validate Milestone**：在所有 slices 完成后做一致性校验，把 roadmap 的成功标准与实际结果对照，避免在封板前漏掉关键缺口

如果 milestone 验证返回 `needs-attention`，自动模式会重试一次。如果再次返回相同结果，自动模式会暂停，等待你处理。请用 `/gsd status` 查看问题，解决后运行 `/gsd validate-milestone`。

### Milestone 完成的幂等行为

Milestone completion 可以安全重试。如果 `complete-milestone` 单元在数据库已经把该 milestone 标记为关闭后再次派发，GSD 会把这次调用视为成功，而不是返回错误。已有的 summary projection 会保持不变，不会追加重复的 completion event，并且工具响应的 details 中会包含 `alreadyComplete: true`，方便 operator 和集成方区分重试与首次完成。

自动循环的终端 closeout 也遵循同样的幂等规则：如果另一个会话已经在为 completion 停止，或数据库已经显示该 milestone 已关闭，循环会按完成状态退出，而不会再次执行 merge、desktop notification、cmux notification 或 stop side effects。

如果 successful milestone merge 之后 post-merge stash restore 失败，自动模式会先记录该 merge 已完成，再停止等待手动恢复 stash。重新运行 `/gsd auto` 不会重复执行已经完成的 merge。

`complete-milestone` 还会强制执行收尾前置条件：每个 slice 都必须有 verdict 为 `PASS` 的 UAT assessment，并且该 milestone 最新的 `milestone-validation` assessment 必须是 `pass`。如果 UAT 缺失或不是 PASS，自动模式会停止并提示运行 `/gsd dispatch uat`、在需要时请求重新运行指定 slice 的 UAT、查看 `/gsd status`，或用 `/gsd dispatch reassess` 添加补救 slice。若 milestone validation 为 `fail`、`partial` 或缺失，则必须先让 `validate-milestone` 写入新的 passing verdict，才能继续 closeout。

## 状态权威

GSD 数据库是 milestone、slice、task、需求、summary 和 completion status 的运行时事实来源。`.gsd/` 中的 markdown 文件是用于审阅、prompt 上下文和 git 历史的投影；除非通过显式 import、recover 或 GSD 写入命令，否则编辑这些投影不会覆盖数据库。

重新打开 slice 后，可在 `.gsd/quarantine/projections/` 找到编辑过的摘要。搁置的 milestone 中，文件与数据库记录的差异不会再阻塞当前 milestone 的单步模式。

Task recovery 的 Attempt、Result、host verification、blocker 和 one-use resume 详细契约以英文 [Auto Mode guide](../../user-docs/auto-mode.md#state-authority) 为唯一权威说明；本地化页面不复制这些会随数据库 schema 演进的约束。

agent-owned recovery abort 在重试预算耗尽后会保持 fail-closed；已 settled 且带有当前 agent-owned `remediate` 操作的 Attempt，也可以在修复完成后要求显式、带证据的 continuation。对于这两种情况，请使用当前 Recovery Action 的精确 ID 运行面向 operator 的 `/gsd recover <recoveryActionId>` 命令。GSD 会先检查该 Recovery Action 是否仍符合恢复条件，再提示输入非空的修复说明和具体的验证证据；命令成功后会要求你重新运行 `/gsd auto`。等价的 control-plane 操作是 `gsd_task_recovery_resume`，自定义客户端同样必须提供修复说明和非空的结构化证据。恢复会保留前一个 Attempt、它的 Result、Recovery Action 及其预算，同时仅授权一次新的、与原 lineage 直接关联的 Attempt。已派发的 worker 不能恢复自己的操作；过期操作、重复授权、open blocker 或后续 Attempt 都会导致恢复请求被拒绝。

投影或 summary 渲染失败属于可重试的交付工作，而不是生命周期回滚理由。数据库 transaction 一旦提交，权威 lifecycle 状态保持不变；失败会作为可见错误暴露出来，并通过后续重试修复投影，而不是把已提交的 completion 回滚到 pending。

## 关键特性

### 每个单元都用全新会话

每个 task、research 阶段和 planning 步骤都会得到一个干净的上下文窗口。没有历史垃圾堆积，也不会因为上下文膨胀导致质量下降。派发 prompt 中已经包含 task plan、历史 summary、依赖上下文、决策记录等必要信息，因此 LLM 一开始就能对齐，而不必先花工具调用去读文件。

### 运行时工具策略

每个 auto-mode unit 都有一个 `UnitContextManifest` 和对应的 `ToolsPolicy`，GSD 会在工具调用前强制执行。Execution units 使用 `all` 模式，可以编辑项目文件、运行 shell 命令并派发 subagents。大多数 planning / discussion units 使用 `planning` 模式：可以广泛读取、只在 `.gsd/` 下写规划产物、只运行只读 shell 命令，并禁止 subagent 派发。部分 planning 和收尾 units 使用 `planning-dispatch` 模式，在保留源文件写入限制和 bash 限制的同时，允许为了 recon、planning 或 review 派发 `subagent`。

超出允许路径的写入、危险 bash 命令，以及非 dispatch planning unit 中的 subagent 派发，都会被硬性阻断。`planning-dispatch` unit 的 prompt 会引导父 agent 使用偏只读的 specialists，例如 `scout`、`planner`、`researcher`、`reviewer`、`security` 或 `tester`；真正的实现型工作仍应留给 `execute-task`。

### 预加载上下文

派发 prompt 会精心组装以下内容：

| 内联产物 | 用途 |
|----------|------|
| Task plan | 告诉 agent 要构建什么 |
| Slice plan | 说明当前 task 在整体中的位置 |
| 历史 task summaries | 告诉 agent 已经完成了什么 |
| 依赖 summary | 提供跨 slice 上下文 |
| Roadmap 摘要 | 说明整体方向 |
| Decisions register | 提供架构上下文 |

具体内联多少内容由你的 [token profile](./token-optimization.md) 控制。`budget` 模式只内联最少上下文，`quality` 模式则把所有内容都内联进去。

### Git 隔离

GSD 支持三种 milestone 隔离模式（通过偏好设置中的 `git.isolation` 配置）：

- **`none`**（默认）：直接在当前分支工作。没有 worktree，也没有 milestone 分支。适合文件隔离会破坏开发工具的热重载场景。
- **`worktree`**：每个 milestone 都运行在 `.gsd-worktrees/<MID>/` 下自己的 git worktree 中，分支名为 `milestone/<MID>`。Worktree 模式要求至少已有一个提交；在没有已提交 `HEAD` 的零提交仓库中，GSD 会临时按 `none` 运行，直到第一次提交存在。所有 slice 工作都会顺序提交，milestone 完成后再整体 squash merge 回主分支。
- **`branch`**：工作发生在项目根目录下的 `milestone/<MID>` 分支上。适合子模块较多、worktree 表现不佳的仓库。

详见 [Git 策略](./git-strategy.md)。

### 并行执行

当项目里存在彼此独立的 milestones 时，可以同时运行它们。每个 milestone 都拥有自己的 worker 进程和 worktree。配置与用法见 [并行编排](./parallel-orchestration.md)。

### 崩溃恢复

自动模式会用锁文件跟踪当前工作单元。如果会话中途退出，下一次执行 `/gsd auto` 时，会读取残留的会话文件，从所有已经落盘的工具调用中综合生成一份恢复简报，然后带着完整上下文继续执行。

**Headless 自动重启：** 当运行 `gsd headless auto` 时，崩溃会触发带指数退避的自动重启（5s → 10s → 30s 上限，默认最多 3 次）。通过 `--max-restarts N` 配置。SIGINT/SIGTERM 不会触发重启。结合崩溃恢复机制，这让真正的“跑一夜直到完成”成为可能。

### Provider 错误恢复

GSD 会对 provider 错误分类，并在安全时自动恢复：

| 错误类型 | 示例 | 动作 |
|----------|------|------|
| **限流** | 429、`too many requests` | 按 `retry-after` 头等待，或默认 60 秒后自动恢复 |
| **服务端错误** | 500、502、503、`overloaded`、`api_error` | 30 秒后自动恢复 |
| **永久错误** | `unauthorized`、`invalid key`、`billing` | 无限期暂停，等待人工恢复 |

对临时性错误通常不需要人工介入，系统会短暂暂停后自动继续。

### 增量记忆

GSD 会在 `memories` 表中维护项目持久记忆，并把其中一部分知识投影回 `.gsd/KNOWLEDGE.md` 方便审阅。Rules、Patterns 和 Lessons 都是由 `/gsd knowledge` 或 `capture_thought` 写入的 memories 行；每次捕获后以及重建时，`KNOWLEDGE.md` 会从数据库重新渲染。

每个工作单元开始时，GSD 会注入从数据库（而不是文件）读取的项目 Rules；Patterns 和 Lessons 则通过 memory block 提供给 agent。数据库不可用时，prompt 会显示 `Project Knowledge unavailable` 块并记录警告；文件不会作为回退。全局的 `~/.gsd/agent/KNOWLEDGE.md` 仍由用户维护，并按原样注入。

### 上下文压力监视器

当上下文使用达到 70% 时，GSD 会向 agent 发送收尾信号，提醒它优先完成可持久化的输出（例如提交、写 summary），避免在 task 中途因为上下文打满而什么都没来得及落盘。

如果模型提供方支持提示缓存且缓存已启用，压缩上下文时生成的摘要可以复用会话中已缓存的提示前缀。

### 有意义的提交信息

提交信息不是通用的 “complete task”，而是从 task summary 生成的。每条提交消息都反映了真正完成了什么，因此 `git log` 看起来更像一份高质量的变更日志。

### 活性兜底机制

请参阅自动模式指南中的[活性兜底机制](../../user-docs/auto-mode.md#liveness-backstop)和[重复收尾失败](../../user-docs/auto-mode.md#repeated-finalize-failures)，了解暂停、wedge 和恢复规则。

### 事后取证

`/gsd forensics` 是一个面向自动模式失败分析的全访问 GSD 调试器，提供：

- **异常检测**：对卡死循环、成本尖峰、超时、产物缺失和崩溃做结构化识别，并标注严重级别
- **单元追踪**：最近 10 次单元执行，包含错误细节和执行时长
- **指标分析**：成本、token 数量和执行时间拆分
- **Doctor 集成**：把 `/gsd doctor` 中的结构性健康问题一起纳入
- **LLM 引导调查**：启动一个拥有完整工具访问权限的 agent 会话来调查根因

```text
/gsd forensics [optional problem description]
```

更多诊断方式见 [故障排查](./troubleshooting.md)。

### 超时监管

三层超时机制可以防止会话失控：

| 超时类型 | 默认值 | 行为 |
|----------|--------|------|
| Soft | 20 分钟 | 警告 LLM 应该开始收尾 |
| Idle | 10 分钟 | 检测停滞并介入 |
| Hard | 30 分钟 | 暂停自动模式 |

恢复引导会提醒 LLM 在真正超时前尽量完成可持久化输出。配置方式如下：

```yaml
auto_supervisor:
  soft_timeout_minutes: 20
  idle_timeout_minutes: 10
  hard_timeout_minutes: 30
  global_idle_timeout_minutes: 60   # 可选：无工作单元在运行达到该分钟数时发出通知（默认：0 = 关闭）
```

### 成本跟踪

每个工作单元的 token 使用量和成本都会被记录，并按阶段、slice 和模型拆分。仪表板会显示运行总量和预测值。预算上限可以在超支前主动暂停自动模式。

详见 [成本管理](./cost-management.md)。

### 自适应重规划

每完成一个 slice，roadmap 都会重新评估。如果最新工作暴露出会改变计划的新信息，后续 slices 就会在继续前被重新排序、添加或删除。被移除的待处理 slice 和 task 会以已取消状态保留在数据库历史中，并从当前 roadmap 或 plan 投影中消失；要重新使用其 ID，必须先显式 reopen。`balanced` 和 `budget` token profile 可以跳过这一阶段。

如果任务报告计划无法按原样执行，自动模式会重新规划并重试一次。重启不会重置该次数。如果再次受阻、有问题需要你决定或需要超出任务范围的工具，自动模式会暂停。处理原因后，请按暂停提示的顺序操作。如果提示中有 `/gsd recover <recoveryActionId>`，请先运行一次 `/gsd auto`（它会再次停止），再运行提示中的恢复命令，最后再运行 `/gsd auto`。

### 验证强制执行

更换任务已保存的 Verify 命令后，下次重试会使用新命令。旧的失败记录保留在历史中。

你可以配置 shell 命令，让它们在每个 task 执行后自动运行：

```yaml
verification_commands:
  - npm run lint
  - npm run test
verification_auto_fix: true    # 默认对可运行但失败的命令自动重试修复
verification_max_retries: 2    # 最大重试次数（默认 2）
```

对于能够运行但检查失败的命令，agent 会看到 verification 输出，并在有限次数内尝试自动修复后重试。缺少可执行文件时的处理方式及任务证据例外，参见[自动模式验证规则（英文）](../../user-docs/auto-mode.md#verification-enforcement)。

### Slice 讨论门

如果你希望每个 slice 开始前都先经过人工确认：

```yaml
require_slice_discussion: true
```

自动模式会在每个 slice 开始前暂停，并把 slice 上下文展示出来供你讨论。确认后才继续执行。适用于高风险项目，尤其是你希望 agent 开始构建前先复核计划的时候。

### HTML 报告

每当 milestone 完成后，GSD 都会在 `.gsd/reports/` 中自动生成一个自包含的 HTML 报告。报告包括项目摘要、进度树、slice 依赖图（SVG DAG）、成本 / Token 柱状图、执行时间线、变更日志、知识库和活跃记忆。没有外部依赖，所有 CSS 和 JS 都会内联。

```yaml
auto_report: true    # 默认开启
```

你也可以随时手动执行 `/gsd export --html` 生成报告，或通过 `/gsd export --html --all`为所有 milestones 一次性生成报告。

### 故障恢复强化

自动模式的可靠性已通过多项机制强化：原子文件写入可避免崩溃时损坏文件；OAuth 拉取超时（30 秒）避免无限挂起；RPC 子进程退出能被检测并报告；blob 垃圾回收可防止磁盘无限增长。结合已有的崩溃恢复和 headless 自动重启，自动模式可以真正支持“扔在那里跑一晚上”的场景。

### 流水线架构

自动循环采用的是线性阶段流水线，而非递归派发。每轮迭代都经过明确的阶段：

1. **Pre-Dispatch**：校验状态、检查守卫、解析模型偏好
2. **Dispatch**：使用聚焦 prompt 执行当前单元
3. **Post-Unit**：关闭该单元、更新缓存、执行清理
4. **Verification**：可选验证门（lint、test 等）
5. **Liveness Backstop**：持久化并裁决未推进状态的结果

这种线性流程更容易调试，占用更少内存（没有递归调用栈），也使错误恢复更清晰，因为每个阶段都有明确的入口和出口条件。

### 实时健康可见性

终端底栏中，后台任务或子代理数量不可用表示 GSD 无法读取该数值，不代表数量为零。紧凑视图中的文件读取结果有时会多显示一行预览。按 `Ctrl+O` 可展开或收起工具输出。

`/gsd doctor` 发现的问题现在会实时出现在三个地方：

- **Dashboard widget**：健康指示器，显示问题数量和严重级别
- **Workflow visualizer**：状态面板中展示问题
- **HTML reports**：生成报告时带出完整健康信息

问题按严重程度分为：`error`（阻塞自动模式）、`warning`（不阻塞）和 `info`（提示性质）。自动模式会在派发时检查健康状态，并可在关键问题出现时主动暂停。

### Prompt 中的技能激活

配置好的技能会被自动解析并注入派发 prompt。agent 会收到一个 “Available Skills” 区块，列出当前上下文匹配的技能，来源包括：

- `always_use_skills`：始终注入
- `prefer_skills`：以偏好形式注入
- `skill_rules`：根据 `when` 条件做条件激活

技能路由偏好详见 [配置](./configuration.md)。

## 控制自动模式

### 启动

```text
/gsd auto
```

### 暂停

按 **Escape**。对话会被保留，你可以继续和 agent 交互、查看状态，或者稍后恢复。

### 恢复

```text
/gsd auto
```

自动模式会读取磁盘状态，并从中断处继续。

### 停止

```text
/gsd stop
```

优雅地停止自动模式。这个命令也可以从另一个终端执行。

### 引导

```text
/gsd steer
```

在不中断流水线的情况下，强制修改计划文档。修改会在下一个阶段边界生效。

### 捕获

```text
/gsd capture "add rate limiting to API endpoints"
```

随手记录想法，不打断当前执行。Captures 会在 tasks 之间自动 triage。详见 [捕获与分流](./captures-triage.md)。

### 可视化

```text
/gsd visualize
```

打开工作流可视化器，交互式查看进度、依赖、指标、时间线、知识、记忆、捕获和导出。详见 [工作流可视化器](./visualizer.md)。

## 仪表板

`Ctrl+Alt+G` 或 `/gsd status` 会显示实时进度：

- 当前 milestone、slice 和 task
- 自动模式的已运行时间和当前阶段
- 每个单元的成本与 token 拆分
- 成本预测
- 已完成和进行中的单元
- 待 triage 的 capture 数量（如果存在）
- 并行 worker 状态（运行并行 milestones 时显示，也包含 80% 预算预警）

## 跳过阶段

Token profile 可以通过跳过某些阶段来降低成本：

| 阶段 | `budget` | `balanced` | `quality` |
|------|----------|------------|-----------|
| Milestone Research | 跳过 | 执行 | 执行 |
| Slice Research | 跳过 | 跳过 | 执行 |
| Reassess Roadmap | 跳过 | 执行 | 执行 |

更多细节见 [Token 优化](./token-optimization.md)。

## 动态模型路由

启用后，自动模式会为简单工作单元（例如 slice completion、UAT）自动选择更便宜的模型，并把昂贵模型保留给复杂工作（例如重规划或架构 task）。详见 [动态模型路由](./dynamic-model-routing.md)。

## 响应式 Task 执行

响应式 task 执行现在默认开启。执行 task 时，GSD 会从数据库 task 行中计划的输入和预期输出推导依赖图，不读取 PLAN 文件。带有 lifecycle 行的 task（`gsd_plan_slice` 规划的每个 task 都有）不会进入并行批次，而是通过顺序执行器逐个运行。默认配置下，只有当至少 3 个 ready tasks 可以被安全评估时，互不冲突的 tasks（没有共享文件读写）才会通过 subagents 并行派发；存在依赖的 tasks 会等待前驱完成。

```yaml
reactive_execution:
  enabled: false    # 显式关闭；省略此配置则保持默认开启
```

依赖图推导是纯函数且确定性的：它会解析 ready-set、检测冲突和死锁，并做相应防护。如果图不明确，或 ready tasks 数量低于阈值，auto-mode 会退回普通顺序执行。显式设置 `reactive_execution.enabled: true` 会使用早期 opt-in 语义下的 2 个 ready tasks 阈值；省略该设置时，会使用默认开启语义下更保守的 3 个 ready tasks 阈值。并行批次中的 verification 结果会被沿用，因此某些 tasks 如果已经通过验证，后续同一 slice 中其他 tasks 完成时就不需要再次验证。

可选调优：

```yaml
reactive_execution:
  enabled: true              # 显式启用阈值：2 个 ready tasks
  max_parallel: 4            # 默认：2，范围：1-8
  isolation_mode: same-tree  # 当前唯一支持的隔离模式
  subagent_model: claude-sonnet-4-6
```

这套实现位于 `reactive-graph.ts`（负责图推导、ready-set 解析、冲突 / 死锁检测），并集成到了 `auto-dispatch.ts` 和 `auto-prompts.ts`。
