# 故障排查

## `/gsd doctor`

内置诊断工具会校验 `.gsd/` 的完整性：

```text
/gsd doctor
```

它会检查：

- 文件结构和命名约定
- roadmap ↔ slice ↔ task 的引用完整性
- 完成状态是否一致
- Git worktree 健康状态（仅 worktree 和 branch 模式；none 模式跳过）
- 过期锁文件和孤儿运行时记录

## 常见问题

### 从 1.23.0 升级到 1.24.0

GSD 1.24.0 需要 Node.js 22.19.0 或更高版本。版本过低时，GSD 无法启动。

**先关闭此项目的所有 GSD 会话，包括各工作树中的会话。如果可能要回退，请在运行 1.24.0 之前复制整个 `.gsd/` 目录。** 如果它是链接，请复制目标目录的全部内容。确认副本中有 `gsd.db`。

首次打开项目数据库的命令会将其从 v51 升级到 v52。`gsd headless status`、`gsd headless query` 和 `gsd read progress --project .` 等读取命令也会触发升级。此后，1.23.0 会拒绝打开数据库，并提示 `gsd.db schema is v52, newer than the v51 this gsd-pi supports. Update gsd-pi (npm i -g @opengsd/gsd-pi) before opening this project.`

如果安装了 SQLite，可在启动 GSD 前到主工作目录运行 `sqlite3 -readonly .gsd/gsd.db "PRAGMA user_version;"` 查看版本。GSD 中的 `/gsd inspect` 显示的是打开数据库**之后**的版本。

#### 升级后恢复数据库

升级 v51 前，GSD 会在数据库旁保存一份副本。旧版本可能已保存过较早的 `gsd.db.backup-v51`，因此升级时的副本可能名为 `gsd.db.backup-v51.latest`。

如果文件被锁定，请关闭其他会话和占用该目录的程序。数据库被锁定时，也可能显示 `DB unavailable` 或超时。不要运行 `/gsd migrate` 来解锁。如果磁盘已满，请在数据库所在的磁盘上腾出空间。然后重试原命令。

要恢复以前的项目记录，请停止自动模式，关闭其他会话。

1. 在主工作目录运行 `/gsd db restore-backup`，选择显示 `quick_check ok` 的最新 v51 副本。原文件名已被占用时，GSD 依次添加 `.latest`、`.latest-2`、`.latest-3` 等后缀。
2. 核对恢复时将替换的内容。例如，如果选中了 `.latest` 副本，请运行 `/gsd db restore-backup --backup .gsd/gsd.db.backup-v51.latest`。如果提示恢复窗口已关闭，请先确认选的是最新副本。
3. 只有在同意替换数据库并放弃备份后的数据库更改时，才继续操作。再次运行上一步的命令，在末尾原样加上输出中的 `--consent=...` 参数。如果项目路径中有空格，请保留以 `.gsd/` 开头的相对路径。

这只能恢复数据库中的记录。1.24.0 重新打开恢复的 v51 副本时就会再次升级它，即使是在恢复过程中。要回退到 1.23.0，请使用升级前保存的整个目录。

#### 回退到 1.23.0

1. 关闭所有 GSD 会话。在原来的工作目录中，把当前 `.gsd/` 里的全部内容移到安全的地方。如果 `.gsd` 是链接，请保留链接，移走它所指向目录的全部内容。对每个用 1.24.0 打开过的项目都要这样做。
2. 将备份的内容复制到已清空的目录中，但不要复制 `worktrees/`。如果移走的内容中有 `worktrees/`，请把该目录移回来，因为其中有代码。除此之外，不要合并新旧两份内容。GSD 记录只会恢复到备份时的状态，代码不会随之回退。
3. 切换回 1.23.0。如果使用 npm 全局安装，请运行 `npm install -g @opengsd/gsd-pi@1.23.0`。如果存在 `~/.gsd/agent/managed-resources.json`，请将它移走。若设置了 `GSD_HOME`，文件位置为 `$GSD_HOME/agent/managed-resources.json`。如果该文件记录的版本较新，1.23.0 会提示 `Version mismatch detected` 并停止启动。
4. 在项目中运行 `gsd headless status`，确认显示的是备份时的进度。

#### 首次启动和无头命令

如果项目的计划文件仍在 `.gsd/milestones/` 中，首次启动时 GSD 会将其迁移到 `.gsd/phases/`。只保存在旧目录中的个人笔记可在 `.gsd-backups/migrate-*/` 备份中找到。

在一台 Windows 电脑上，需要迁移的项目首次启动时，60 个 milestone 约需 100 秒，150 个约需 250 秒。等待时间计入[无头模式下每次尝试的时限](./commands.md#headless-模式)。`gsd headless status` 的默认时限为 5 分钟，加上 `--timeout 0` 可取消该时限。

现在，无头命令被拒绝或执行失败时，退出码为 `1`，被阻塞时为 `10`。如果脚本依赖这些情况下原先的退出码 `0`，请更新脚本。

### 计划文件迁移中断

如果启动时显示 `GSD did not finish the move of the plan files to .gsd/phases`，请查看后面的原因。迁移中断时，GSD 会继续启动并在下次启动时重试。如果无法打开工作流数据库，启动也可能失败。

项目仍在使用旧的 `.gsd/milestones/` 目录结构。GSD 会备份旧文件，再根据数据库重新生成计划文件。只在文件中做的修改不会导入数据库。

如果提示 `authority-missing`，请先[检查可恢复的数据库备份](#升级后恢复数据库)，或运行 `/gsd recover` 预览旧版 Markdown 导入。只有明确要从空数据库开始、不保留原有历史时，才使用 `/gsd db start-empty`。如果有其他程序打开了数据库，请关闭它和项目的其他 GSD 窗口，再重试。

关闭占用项目目录的程序，然后从项目根目录重新启动 GSD。如果 GSD 提示运行 `/gsd doctor rescue`，请停止自动模式，关闭此项目的其他 GSD 窗口。

在项目根目录运行 `/gsd doctor rescue` 预览修复方案，这一步不会更改项目文件。也可以运行 `gsd headless doctor rescue`，显示待确认的方案后，命令会返回 `1`。核对方案后，如果同意修复，请原样运行输出中带有 `--consent=...` 的命令。如果方案有变，请重新核对。

如果迁移被强制中止且 GSD 提示迁移仍在进行，请在中止满 10 分钟后重新预览。修复会把旧计划目录移到 `.gsd/quarantine/rescue-*/`，并根据数据库重写文件。只存在于文件中的计划和笔记不会自动合并，请到 `.gsd-backups/rescue-*/` 里找回。该备份不包含 `.gsd/worktrees/` 或 `gsd.db-shm`。

不要把旧目录复制回 `.gsd/`，否则项目可能再次卡住。请把需要的文件复制到 `.gsd/` 和 `.gsd-backups/` 之外的新目录，与 `.gsd/phases/` 中的文件对比，再通过 GSD 补录缺少的内容。

### 升级后提示已移动 slice 文件

只有实际移动了文件时，GSD 才会提示。旧版本可能用 milestone 的文件名保存了同编号 slice 的内容。请先更新 GSD，重启所有会话（包括各工作树中的会话），再运行 `/gsd rebuild markdown` 重新生成文件。文件名含 `PRE3237` 的是保留的旧文本，正常文件名对应当前文本。

如果验收结论与评估记录无法明确对应，或 UAT 文本有冲突，GSD 会撤销旧结论并列出需要重新验收的 slice。`/worktree import-db <name>` 的预览也会列出这些项。要让可选的验收检查也重新运行，请在 `PREFERENCES.md` 中将 `uat_dispatch` 设为 `true`。

如果 `/gsd doctor` 报告 `slice_copy_under_milestone_name`，运行 `/gsd doctor fix` 将旧副本移至 `.gsd/quarantine/artifacts/`。若 milestone 的原文已被覆盖，请从 Git 历史中找回，并为该 milestone 重新保存到数据库。

### 移动或复制中断后如何恢复

如果 GSD 1.24.0 或更高版本在移动或复制中断后留下尚未处理完的恢复日志，请使用 1.24.0 或更高版本完成恢复。GSD 1.23.0 及更早版本无法读取新格式的日志，打开项目时会停止。请用更新后的版本重新打开项目。如果仍无法写入，请运行 `/gsd doctor` 查看 GSD 保留的文件。

### 自动模式在同一个单元上循环

**症状：** 同一个工作单元（例如 `research-slice` 或 `plan-slice`）被反复派发，随后因 artifact 重试耗尽或 liveness wedge 而停止。

**原因：**

- 崩溃后的缓存过期：内存中的文件列表没有反映新产物
- LLM 没有生成预期的 artifact 文件

**解决：** 先运行 `/gsd doctor` 修复状态，然后执行 `/gsd auto` 恢复。如果问题持续存在，检查预期 artifact 文件是否确实已经写到磁盘。

### 自动模式因 liveness wedge 停止

**症状：** 自动模式报告 wedge id、阻塞它的守卫和获准的恢复操作。再次运行 `/gsd auto` 时，会重复显示同一通知而不会进入循环。

**原因：** 同一守卫或未推进状态的结果两次读取到完全相同的输入。wedge 存储在工作流数据库中，因此其他单元的穿插派发和进程重启都不会清除它。

**解决：** 先执行 wedge 通知中打印的获准恢复操作，再原样运行通知给出的 `/gsd auto --resume-wedge <id>` 命令；该 ID 必须指向当前 open wedge。GSD 会重新检查最初触发 wedge 的守卫，并且只在阻塞解除后恢复。如果恢复操作不完整，wedge 及其计数器会保持不变，自动模式也会继续停止。

### Worktree 中出现了错误文件

**症状：** Planning 产物或代码被写到了错误目录。

**原因：** LLM 把内容写回了主仓库，而不是 worktree。

**解决：** 该问题已在近期版本 修复。如果你仍在旧版本，请更新。现在 dispatch prompt 已包含明确的工作目录指令。

### 安装后出现 `command not found: gsd`

**症状：** `npm install -g @opengsd/gsd-pi` 成功，但系统找不到 `gsd`。

**原因：** npm 的全局 bin 目录没有加入 shell 的 `$PATH`。

**解决：**

```bash
# 找出 npm 安装二进制的目录
npm prefix -g
# 输出：/opt/homebrew（Apple Silicon）或 /usr/local（Intel Mac）

# 如果缺失，把 bin 目录加入 PATH
echo 'export PATH="$(npm prefix -g)/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

**临时方案：** 直接执行 `npx @opengsd/gsd-pi`，或使用 `$(npm prefix -g)/bin/gsd`。

**常见原因：**

- **Homebrew Node**：理论上 `/opt/homebrew/bin` 应该在 PATH 里，但如果 shell profile 没有初始化 Homebrew，就可能缺失
- **版本管理器（nvm、fnm、mise）**：全局 bin 路径是按版本区分的，需确保版本管理器正确初始化
- **oh-my-zsh**：`gitfast` 插件会把 `gsd` alias 到 `git svn dcommit`。可通过 `alias gsd` 检查，并在需要时取消 alias

### `npm install -g @opengsd/gsd-pi` 失败

**常见原因：**

- 缺少 workspace packages：已在近期版本 修复
- Linux 上 `postinstall` 卡住（Playwright `--with-deps` 触发 sudo）：已在近期版本 修复
- Node.js 版本过低：要求 ≥ 22.19.0
- 如果 RTK 解压失败，请检查系统的 `tar` 是否可用（Windows 上为 `System32\tar.exe`）。

如果 `gsd-browser` 无法从 GitHub 下载对应版本的文件，或无法验证文件的校验和，npm 就会停止整个 `gsd-pi` 的安装。浏览器助手的安装程序不会尝试其他版本。请确认可以从 GitHub 下载该版本的文件，然后重试安装。

### 自动模式中的 provider 错误

**症状：** 自动模式因为 provider 错误暂停（限流、服务端错误、认证失败）。

**GSD 的处理方式：**

| 错误类型 | 自动恢复？ | 延迟 |
|----------|------------|------|
| Rate limit（429、`too many requests`） | ✅ 是 | `retry-after` 头或默认 60 秒 |
| Server error（500、502、503、`overloaded`） | ✅ 是 | 30 秒 |
| Auth / billing（`unauthorized`、`invalid key`） | ❌ 否 | 需要手动恢复 |

对于瞬时错误，GSD 会短暂停顿后自动继续。对于永久性错误，建议配置 fallback models：

```yaml
models:
  execution:
    model: claude-sonnet-4-6
    fallbacks:
      - openrouter/minimax/minimax-m2.5
```

**Headless 模式：** `gsd headless auto` 在进程崩溃时会自动重启整个进程（默认 3 次，带指数退避）。与 provider 错误自动恢复配合后，能支持真正的夜间无人值守运行。

常见的 provider 配置问题（role 错误、streaming 错误、model ID 不匹配）见 [Provider 设置指南：常见坑点](./providers.md#common-pitfalls)。

### 达到预算上限

**症状：** 自动模式因 “Budget ceiling reached” 暂停。

**解决：** 提高偏好设置中的 `budget_ceiling`，或者切换到 `budget` token profile 降低每个工作单元成本，然后再执行 `/gsd auto` 恢复。

### 自动模式提示另一个会话正在运行

等待另一个会话结束，或运行 `/gsd stop`。仅当该会话卡住时，才在 `/gsd auto` 中选择 **Force start**。三秒后，GSD 可能会强制终止该会话及其子进程，未完成的工作可能会丢失。

若会话已意外退出，请先查看 `/gsd doctor` 的报告，再运行 `/gsd doctor fix` 清理过期的运行记录。然后重试 `/gsd auto`。请保留 `.gsd/auto.lock`，GSD 用它判断哪个会话正在运行。如果 GSD 显示了移除锁的命令，请等此项目的其他会话全部停止后再执行。

### 自动模式提示 `gsd.db` 被锁定

关闭此项目的其他会话后，重试 `/gsd doctor`。切勿删除 `gsd.db`、`gsd.db-wal` 或 `gsd.db-shm` 来解锁。

- **Windows** — 在资源监视器的“关联的句柄”中搜索 `gsd.db`。确认可以安全停止后，关闭占用它的程序。Doctor 无法在 Windows 上替你停止该程序。
- **macOS 和 Linux** — 核对 `db_locked` 列出的进程。请先关闭自己的其他会话，再运行 `/gsd doctor fix`。它可能会停止仍打开、正在等待你输入的 GSD 会话。Doctor 必须能读取数据库。它只会停止属于你、已启动至少 5 分钟、当前处于休眠或空闲状态且仍是 Doctor 检查过的那个 GSD 进程。即使没有对应的工作进程记录，也可能修复。如果进程 ID 已被重用，Doctor 会跳过它。如果运行中或正在停止的工作进程在最近 5 分钟内有心跳，或心跳无法读取，Doctor 会跳过它。

如果 Doctor 跳过了某个进程，请查看原因，在原终端关闭残留的会话。再次运行 `/gsd doctor` 后再试 `/gsd auto`。

### Git merge 冲突

**症状：** 大多数 `/gsd` 命令被拦截，或自动模式因未解决的 Git 冲突而暂停/停止。

**机制：** 在多数 `/gsd` 命令执行前，GSD 会探测项目根目录（以及存在时的活跃 milestone worktree）中的未合并路径、冲突标记（`git diff --check`）和残留的 merge/rebase 状态。它会自动修复安全路径（`.gsd/` 运行时文件与构建产物），在无未合并路径时中止陈旧的 merge 状态，若仍存在产品代码冲突则拦截。

**解决：**

- 手动解决源代码中的冲突后运行 `/gsd doctor`。
- 冲突未清空前仍可使用：`/gsd doctor`、`/gsd closeout …`、`/gsd dispatch complete-milestone …`。
- 待 `git status` 干净后重试原命令。

自动模式在 heal 后若仍有产品冲突会**暂停**；若无法验证 Git 状态（探测失败）则**停止**（fail-closed）。

### Pre-dispatch 提示 milestone integration branch 已不存在

**症状：** 自动模式或 `/gsd doctor` 报告某个 milestone 记录的 integration branch 已经不在 git 中。

**这意味着什么：** GSD 数据库中为该 milestone 记录的 integration branch（`<MID>-META.json` 只是这条记录的副本）仍然是启动时的 branch，但该 branch 之后被重命名或删除了。

**当前行为：**

- 如果 GSD 能确定性地恢复到一个安全 branch，就不会再直接 hard-stop 自动模式
- 安全回退的顺序是：
  - 显式配置且存在的 `git.main_branch`
  - 仓库自动检测到的默认 integration branch（例如 `main` 或 `master`）
- 在这种情况下，`/gsd doctor` 会给出 warning，而 `/gsd doctor fix` 会把过期的 metadata 改写为当前有效 branch
- 如果无法确定安全回退 branch，GSD 仍会阻止继续运行

**解决：**

- 先执行 `/gsd doctor fix`，在安全回退很明显时自动改写过期 metadata
- 如果 GSD 仍然阻塞，则请重新创建缺失 branch，或更新 git 偏好设置，让 `git.main_branch` 指向一个真实存在的 branch

### Milestone entry 因 worktree 隔离降级而被阻塞

**症状：** 自动模式在进入 milestone 时报告 `isolation-degraded`，通常发生在之前的 worktree 创建或清理失败之后，Windows 上更常见。

**原因：** 编辑器、终端、杀毒软件、索引器或 Git 工具仍然占用旧的 `.gsd-worktrees/*` 路径，导致 GSD 无法恢复干净的 worktree 隔离。

**解决：**

- 关闭可能占用旧 worktree 路径的工具
- 如果旧 worktree 中还有需要保留的更改，运行 `/gsd worktree merge <MID>`
- 如果旧 worktree 已经无用，运行 `/gsd worktree remove <MID>`
- 运行 `/gsd doctor fix`，然后用 `/gsd auto` 重试；如果 fallback 已经成功，该 milestone 会继续在项目根目录的 `milestone/<MID>` 分支上运行

### 写 `.gsd/` 文件时出现瞬时 `EBUSY` / `EPERM` / `EACCES`

**症状：** 在 Windows 上，自动模式或 doctor 在更新 `.gsd/` 文件时偶发 `EBUSY`、`EPERM` 或 `EACCES`。

**原因：** 杀毒软件、索引器、编辑器或文件监视器可能会在 GSD 执行原子 rename 的瞬间，短暂锁住目标文件或临时文件。

**当前行为：** GSD 现在会对这类瞬时 rename 失败做短时、有上界的退避重试；这样既能覆盖短暂锁竞争，也不会因为真正的文件系统问题而无限挂起。

**解决：**

- 重新执行操作；大多数瞬时锁竞争会很快自行解除
- 如果错误持续，关闭可能占用该文件的工具后再试
- 如果反复失败，运行 `/gsd doctor`，确认仓库状态依旧健康，并记录具体路径与错误码

### Node v24 Web 启动失败

**症状：** 在 Node v24 上执行 `gsd --web` 时，报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`。

**原因：** Node v24 修改了对 `node_modules` 的 type stripping 行为，导致 Next.js Web 构建失败。

**解决：** 已在近期版本 修复（#1864）。升级到最新版本。

### 孤儿 Web server 进程

**症状：** `gsd --web` 因端口 3000 已被占用而失败，但实际上并没有运行中的 GSD 会话。

**原因：** 上一次 Web server 退出时未能清理进程。

**解决：** 已在近期版本 修复。现在 GSD 会自动清理过期的 Web server 进程。如果你还在旧版本，可手动终止孤儿进程：`lsof -ti:3000 | xargs kill`。

### 非 JS 项目被 worktree health check 阻挡

**症状：** 在不使用 Node.js 的项目（例如 Rust、Go、Python）中，worktree health check 失败或阻塞自动模式。

**原因：** 在较早的版本中，worktree health check 只识别 JavaScript 生态。

**解决：** 已在近期版本 修复（#1860）。现在 health check 已支持 17+ 生态。升级到最新版本。

### 德语 / 非英语 locale 下的 git 错误

**症状：** 当系统 locale 不是英语（例如德语）时，Git 命令失败或输出异常。

**原因：** GSD 之前假设 git 输出永远是英文。

**解决：** 已在近期版本 修复。现在所有 git 命令都会强制 `LC_ALL=C`，从而无论系统 locale 如何，都保证 git 输出一致为英文。

## MCP Client 问题

### `mcp_servers` 显示没有已配置 servers

**症状：** `mcp_servers` 报告没有配置任何 server。

**常见原因：**

- 当前项目里不存在 `.mcp.json` 或 `.gsd/mcp.json`
- 配置文件不是合法 JSON
- 你是在另一个项目目录中配置的 server，但当前启动 GSD 的目录不同

**解决：**

- 把 server 配置加到 `.mcp.json` 或 `.gsd/mcp.json`
- 确认文件能被正常解析为 JSON
- 重新执行 `mcp_servers(refresh=true)`

### `mcp_discover` 超时

**症状：** `mcp_discover` 因超时失败。

**常见原因：**

- Server 进程启动了，但没有完成 MCP 握手
- 配置的命令指向一个启动时会卡住的脚本
- Server 正在等待某个不可用依赖或后端服务

**解决：**

- 在 GSD 外部直接运行该命令，确认 server 能真正启动
- 检查后端 URL 或依赖服务是否可达
- 如果是本地自定义 server，确认它使用的是 MCP SDK 或正确的 stdio 协议实现

### `mcp_discover` 报 connection closed

**症状：** `mcp_discover` 立即失败，并提示连接被关闭。

**常见原因：**

- 可执行文件路径错误
- 脚本路径错误
- 缺失运行时依赖
- Server 在响应前就崩溃了

**解决：**

- 确认 `command` 和 `args` 路径正确且尽量使用绝对路径
- 手动运行命令，查看导入 / 运行时错误
- 检查配置中的解释器或运行时在当前机器上是否存在

### `mcp_call` 因缺少必填参数失败

**症状：** MCP tool 已成功发现，但调用时因缺少必填字段而校验失败。

**常见原因：**

- 调用形状写错了
- 目标 server 的 tool schema 已更新
- 你调用的是旧 server 定义或旧分支构建

**解决：**

- 重新执行 `mcp_discover(server="name")`，确认实际要求的参数名
- 按 `mcp_call(server="name", tool="tool_name", args={...})` 的形式调用
- 如果你正在开发 GSD 本身，在 schema 变更后重新执行 `npm run build`

### 本地 stdio server 手动可用，但在 GSD 中不可用

**症状：** 手动执行 server 命令没有问题，但 GSD 连接不上。

**常见原因：**

- Server 依赖某些 GSD 不会继承的 shell 状态
- 相对路径只有在另一个 working directory 中才成立
- 需要的环境变量存在于你的 shell 中，但没有写进 MCP 配置

**解决：**

- 对 `command` 和脚本参数都使用绝对路径
- 把所需环境变量写进 MCP 配置的 `env` 块
- 有必要时，在 server 定义里显式设置 `cwd`

### Session lock 被另一个终端中的 `/gsd` 抢走

**症状：** 在第二个终端运行 `/gsd`（step mode）时，正在运行的自动模式会话失去了锁。

**解决：** 已在近期版本修复。现在裸 `/gsd` 不会再从运行中的自动模式会话手里抢 session lock。升级到最新版本。

### Worktree 中的提交落到了 main，而不是 `milestone/<MID>` 分支

**症状：** 自动模式在 worktree 中提交时，最终落在了 `main`，而不是 `milestone/<MID>`。

**解决：** 已在近期版本修复。现在 dispatch 前会重新校正 CWD，并在失败时清理过期 merge 状态。升级到最新版本。

### Extension loader 因 subpath export 错误而失败

**症状：** 扩展加载时报 `Cannot find module`，并且错误信息引用了 npm subpath exports。

**原因：** Extension loader 中的动态导入过去无法解析 npm subpath exports（例如 `@pkg/foo/bar`）。

**解决：** 已在近期版本 修复。现在 extension loader 会自动解析 npm subpath exports，并为动态导入创建 `node_modules` symlink。升级到最新版本。

## 恢复流程

### 重置自动模式状态

请按[自动模式提示另一个会话正在运行](#自动模式提示另一个会话正在运行)中的步骤处理。

### 重置路由历史

如果自适应模型路由给出了糟糕的结果，可以清空路由历史：

```text
/gsd rate reset
```

### 完整重建状态

```text
/gsd doctor
```

Doctor 会从磁盘上的 plan 和 roadmap 文件重建 `STATE.md`，并修复检测到的不一致项。

## 获取帮助

- **GitHub Issues：** [github.com/open-gsd/gsd-pi/issues](https://github.com/open-gsd/gsd-pi/issues)
- **Dashboard：** `Ctrl+Alt+G` 或 `/gsd status`，查看实时诊断信息
- **Forensics：** `/gsd forensics`，用于对自动模式失败做结构化事后分析
- **Session logs：** `.gsd/activity/` 中包含用于崩溃取证的 JSONL 会话转储

## iTerm2 专属问题

### Ctrl+Alt 快捷键触发了错误动作（例如 Ctrl+Alt+G 打开了外部编辑器，而不是 GSD dashboard）

**症状：** 按下 Ctrl+Alt+G 后，会触发外部编辑器提示（Ctrl+G），而不是 GSD dashboard。其它 Ctrl+Alt 快捷键也表现得像它们对应的 Ctrl-only 快捷键。

**原因：** iTerm2 默认的 Left Option Key 设置是 “Normal”，这会吞掉 Ctrl+Alt 组合中的 Alt 修饰键。终端实际只收到了 Ctrl，所以 Ctrl+Alt+G 最终变成 Ctrl+G。

**解决：** 在 iTerm2 中进入 **Profiles → Keys → General**，把 **Left Option Key** 改成 **Esc+**。这样 Alt / Option 会发送 escape 前缀，终端应用就能正确识别 Ctrl+Alt 快捷键。

## Windows 专属问题

### Windows 上 LSP 返回 ENOENT（MSYS2 / Git Bash）

**症状：** LSP 初始化因 `ENOENT` 失败，或者把 `/c/Users/...` 这类 POSIX 路径错误地解析为 `C:\Users\...`。

**原因：** MSYS2 / Git Bash 中的 `which` 命令返回的是 POSIX 风格路径，而 Node.js 的 `spawn()` 无法正确解析。

**解决：** 已在近期版本 修复，Windows 现在改用 `where.exe`。升级到最新版本。

### 构建 WXT / 浏览器扩展时出现 EBUSY

**症状：** 构建浏览器扩展时出现 `EBUSY: resource busy or locked, rmdir .output/chrome-mv3`。

**原因：** Chromium 浏览器仍然从构建输出目录加载着该扩展，导致目录无法删除。

**解决：** 关闭浏览器中的该扩展，或者在 WXT 配置里使用不同的 `outDirTemplate`，避开被锁住的目录。

## 数据库问题

### “GSD database is not available”

**症状：** `gsd_decision_save`（及其别名 `gsd_save_decision`）、`gsd_requirement_update`（及其别名 `gsd_update_requirement`）或 `gsd_summary_save`（及其别名 `gsd_save_summary`）报这个错误。

**原因：** SQLite 数据库未初始化。这个问题会出现在较早的版本中的手动 `/gsd` 会话（非自动模式）中。

**解决：** 已在近期版本 修复。现在数据库会在第一次 tool call 时自动初始化。升级到最新版本。

## Verification 问题

### Verification gate 因 shell 语法错误失败

**症状：** 在 verification 阶段出现 `stderr: /bin/sh: 1: Syntax error: "(" unexpected`。

**原因：** 某个描述性字符串（例如 `All 10 checks pass (build, lint)`）被误当成 shell 命令执行。这通常发生在 task plans 的 `verify:` 字段里写了 prose，而不是实际命令。

**解决：** 已在近期版本 修复，现在偏好命令会先通过 `isLikelyCommand()` 过滤。请确保偏好中的 `verification_commands` 只包含合法 shell 命令，而不是文字描述。

## LSP（Language Server Protocol）

### “LSP isn't available in this workspace”

GSD 会根据项目文件自动检测 language servers（例如 `package.json` → TypeScript、`Cargo.toml` → Rust、`go.mod` → Go）。如果没有检测到 server，agent 会跳过 LSP 功能。

**查看状态：**

```bash
lsp status
```

它会显示哪些 servers 已经激活；如果一个都没找到，也会说明原因，包括发现了哪些项目标记、但缺失了哪些 server 命令。

**常见修复方式：**

| 项目类型 | 安装命令 |
|----------|----------|
| TypeScript / JavaScript | `npm install -g typescript-language-server typescript` |
| Python | `pip install pyright` 或 `pip install python-lsp-server` |
| Rust | `rustup component add rust-analyzer` |
| Go | `go install golang.org/x/tools/gopls@latest` |

安装完成后，执行 `lsp reload` 即可重新检测，无需重启 GSD。

## Notifications

<a id="notifications-not-appearing-on-macos"></a>

### macOS 上通知不显示

**症状：** 偏好中已设置 `notifications.enabled: true`，但自动模式期间没有任何桌面通知（没有 milestone 完成提示、预算预警或错误通知），同时日志里也没有报错。

**原因：** GSD 在 macOS 上会把 `osascript display notification` 作为回退方案。这个命令的通知归属你的终端应用（Ghostty、iTerm2、Alacritty、Kitty、Warp 等）。如果该终端应用在 System Settings → Notifications 中没有权限，macOS 会静默丢弃通知，而 `osascript` 仍然返回 0，不会报错。

很多终端应用只有在成功送出过至少一条通知后，才会出现在通知设置面板里，这就形成了“先能通知，系统才给你配置通知”的鸡生蛋蛋生鸡问题。

**推荐修复方式：** 安装 `terminal-notifier`，它会注册为独立的 Notification Center 应用：

```bash
brew install terminal-notifier
```

GSD 在检测到 `terminal-notifier` 可用时会自动优先使用它。首次使用时，macOS 会弹出通知权限请求，这是预期行为。

**替代修复方式：** 进入 **System Settings → Notifications**，为你的终端应用启用通知。如果终端应用不在列表中，可以先在 Terminal.app 中手动发送一条测试通知，注册出 “Script Editor”：

```bash
osascript -e 'display notification "test" with title "GSD"'
```

**验证：** 完成任一修复后，用下面命令测试：

```bash
terminal-notifier -title "GSD" -message "working!" -sound Glass
```
