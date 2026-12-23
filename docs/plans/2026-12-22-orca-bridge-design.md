# Orca L1 CLI 桥接设计

日期：2026-12-22，Asia/Shanghai。
状态：**用户已于 2026-12-22 认可设计，§7 三个问题都按建议 A；代码已实现**。验收结果见 §6。
上位文档：[1.0 做完标准](2026-12-04-v1-definition-of-done.md) §7.3（L1）、§7.4（S2）。
相关：[包边界设计](2026-12-06-package-boundary-design.md)、[Provider 层设计](2026-12-04-provider-layer-design.md) D4、
[受管执行流程](../../skills/todo/references/execution.md)。

## 1. 目标与结论

Todo 的受管计划经用户确认后，由 contribbot 让 Orca 建好 worktree、绑定为执行工作区，再启动用户选的 Agent。

结论：**可行，但不建议用一条 `create --agent --prompt` 做完**。建议拆成三步：

```
prepare：查门禁 → 存启动记录 → Orca 建 worktree（不带 Agent）
bind   ：现有 contribbot-exec bind，不改
start  ：核对绑定 → Orca 在这个 worktree 里启动 Agent
```

原因是时序：实测 `create --agent` 约 1 秒返回，此时 Agent 已经在跑。
`bind` 会把当时的文件记成「起始候选」，后绑定就可能把 Agent 的改动算进起点，之后的差异和证据都不准。

| 名词 | 意思 | 备注 |
| --- | --- | --- |
| 起始候选（baseline） | 绑定时对工作区文件拍的快照，之后的改动都和它比 | 由现有 `bind` 生成 |
| 启动记录 | contribbot 在调用 Orca **之前**写下的本地文件，记着这次要建什么、用哪个 ID | 本设计新增 |
| 操作 ID | 启动 Agent 时交给 Orca 的唯一编号；同一编号重复提交，Orca 返回原结果 | 对应 `--retry-launch` |

## 2. S2 实测

环境：macOS，Orca 1.4.281，CLI `/usr/local/bin/orca`，经 SSH 在 Orca 外执行。
当时 Orca 在运行但窗口关着（`runtime.state=graph_not_ready`、`runtime.reachable=true`），不影响建 worktree 和启动 Agent。
用了两个自建的临时仓库，origin 写成 GitHub 形式，但 git 操作指向本地裸库。

### 2.1 正常路径

| 项目 | 结果 | 备注 |
| --- | --- | --- |
| `--repo` 取值 | `path:<绝对路径>`、`id:<仓库 ID>` 都可用 | 帮助里还有 `name:`，未测，且可能重名；桥接用 `path:` |
| 前置条件 | 仓库必须先在 Orca 注册 | `orca repo add --path <路径> --json` |
| 返回值 | 路径在 `result.worktree.path`，分支在 `.branch`，起点提交在 `.head` | 带 Agent 时另有 `result.launch`，内含 `operationId` |
| worktree 位置 | `~/orca/workspaces/<仓库名>/<name>` | 是普通的 git linked worktree，origin 与原仓库一致 |
| 默认起点 | `origin/main`，**不是**本地 `main` | 本地未推送的提交不会带过去；`--base-branch main` 可以指定本地分支 |
| Codex 带提示词启动 | 收到提示词并回复，状态到 `done` | S2 的通过标准满足 |
| Claude Code 带提示词启动 | 进程参数里有完整提示词，但**停在权限确认框**，状态 `waiting` | 见 §2.3，没有替用户点确认 |
| 分两步：先建，再 `orca agent launch` | 建好后 Agent 数为 0；随后启动成功，Codex 回复 `OK` | 本设计采用的路径 |

### 2.2 失败与重试

| 情况 | 表现 | 备注 |
| --- | --- | --- |
| 仓库未注册，或 ID 不存在 | `ok:false`，`repo_not_found`，退出码 1 | 没有副作用 |
| Agent 名不认识 | `invalid_argument: Unknown TUI agent` | 没有建 worktree |
| Orca 没运行 | `status` 返回 `not_running`；`create` 返回 `runtime_unavailable`，退出码 1 | 用空 HOME 模拟，没有关用户的 Orca |
| **同名再建一次** | **成功**，悄悄建出 `<name>-2` | 直接重试必然重复 |
| 自带操作 ID，参数相同再提交 | 返回原来的 worktree 和终端，没有新建 | 换目录执行也一样 |
| 同一操作 ID，提示词变了 | `agent_session_operation_conflict` | 没有新建 |
| 只建 worktree 时带操作 ID | `--retry-launch requires --agent` | 所以这一步要靠标记找回 |
| **回复丢失**：worktree 目录出现后杀掉客户端，收到 0 字节 | Orca 仍然建完；用原操作 ID 重试，返回原 worktree | 带 Agent 的 `create` 实测 |
| `--comment` 里写标记 | `orca worktree list --json` 能按标记找到 | 用户和 Agent 都能改备注，所以名称里也放标记 |

操作 ID 的格式是「13 位毫秒时间戳-32 位十六进制」，格式不对会被拒绝。

### 2.3 权限：Orca 当前以完全放开的权限启动 Agent

| Agent | 实际启动方式 | 备注 |
| --- | --- | --- |
| Claude Code | `--dangerously-skip-permissions`，首次停在 Bypass Permissions 确认框 | 返回仍写 `handed-to-terminal`，所以**不能把它当成提示词已被处理** |
| Codex | 界面显示 `permissions: YOLO mode` | 直接开始工作 |

这台 Mac 上的 Orca 就是这样启动的。命令行没有按次收紧权限的参数，要改只能改 Orca 设置。见问题 1。

### 2.4 S2 时没有验证的

| 项目 | 影响 | 备注 |
| --- | --- | --- |
| Orca 重启后，操作 ID 是否仍能重放 | 若不能，重启后重试可能重复启动 | 没有重启用户的 Orca；§5 按「可能不能」处理 |
| 对 Orca 建出的 worktree 执行真实的 `bind` | — | 已在第二步实测通过，见 §6 |
| Windows（S5） | 路径和启动方式可能不同 | 1.0 以 macOS 优先 |
| 仓库自带的 setup 脚本 | 可能在绑定时还在改文件 | 测试都用了 `--setup skip`，桥接也默认跳过 |

清理：临时仓库、7 个 worktree、Orca 注册记录和测试产生的 `~/orca` 都已删除，Orca 里仍只有 `~`。
Agent 自己留下的痕迹没有动：`~/.claude.json` 里 1 条临时路径的项目记录，以及 `~/.codex/sessions` 里的测试会话。

## 3. 代码放在哪

放在 `packages/runner`，新增 `src/orca/`，入口是 `contribbot-run workspace prepare | start | status`。

| 包 | 改动 | 备注 |
| --- | --- | --- |
| `runner` | Orca 调用、返回值校验、启动记录、三个命令 | 只取用到的字段，其余忽略，Orca 加字段不会出错 |
| `core` | 不改 | 只复用已有的读取、锁和 `assertDispatchAllowed`；没有 Orca 类型，也没有 Agent 名 |
| `mcp` | 不改 | `bind` 原样使用；不碰 `server.ts` 和上游工具 |
| `app-server` | 不改 | 以后界面要显示启动状态时再单独设计 |
| `skills/todo` | 增加一节流程说明 | 第二步随代码一起改 |

runner 按边界规则不能依赖 mcp，而 `bind` 的实现在 mcp 里。
所以 `prepare` 不自己绑定，只输出一份填好的 `bind` 请求，由主 Agent 交给 `contribbot-exec bind`。
这样绑定只有一份实现，也绕不过去。

Agent 名是用户传入的字符串，用 `orca agent installed --json` 核对是否已安装，代码里不列名单。

## 4. 流程与门禁

| 步骤 | 做什么 | 不满足时 | 备注 |
| --- | --- | --- | --- |
| 1. `prepare` 检查 | 计划是最新版且已确认，摘要与请求一致；没有暂停、取消或收尾；没有未处置的操作；还没有绑定工作区（绑定后、启动前又确认了新计划时，可沿用同一个 worktree 重新绑定） | 拒绝，**不调用 Orca** | 计划未确认时提示先用 `todo_plan` 确认 |
| 2. `prepare` 检查仓库 | 本地仓库的 origin 就是该 Todo 的 GitHub 仓库；Orca 可连接；仓库已注册；Agent 已安装 | 拒绝并说明缺什么 | 提前查 origin，避免建完才发现绑不上 |
| 3. `prepare` 建 worktree | 先存启动记录，再调用 Orca；核对返回的路径、git 目录和起点提交 | 见 §5 | 起点必须在请求里写明，不用 Orca 的默认值 |
| 4. `bind` | 现有流程，生成起始候选 | 现有报错 | 已确认计划的检查在这里会再做一次 |
| 5. `start` | 先显示权限提示，请求里带上用户同意启动的原话；重读 Todo：绑定的就是这个 worktree，计划没变，仍允许派工；再启动 Agent | 拒绝，不启动 | 防止绑定之后计划变了或用户喊停 |
| 6. `status` | 只读查询 Agent 状态 | — | 只显示，不写入 Todo |

**谁负责**：在 Orca 里启动的 Agent 就是这次执行的负责人。`bind` 的 `owner` 用启动记录里生成的名字，
并写进提示词，因为后面 `yield` 要求是同一个负责人。发起启动的会话此后不再写这个工作区。
这不是 `delegate-*` 委派，不会多出第二层候选。

**提示词**：只放仓库、Todo ID、执行 ID、计划摘要、负责人名字，以及「先用 `todo_context(mode=resume)` 读取计划，按受管流程执行」。
不放计划全文，因为提示词会出现在进程参数里，本机其他进程看得到；计划以 contribbot 里的为准，也避免两份内容不一致。
前提是这个 Agent 已接好 contribbot 的 MCP（S1 已验证 Claude Code 和 Codex）和 todo 技能。

**完成**：Orca 的 `done` 只表示 Agent 这一轮停了。Todo 仍然要经过 `yield`、检查、验收和用户的完成决定。
桥接不提交、不推送、不删除 worktree。

## 5. 不重复创建

启动记录存在该项目数据目录的 `workspace-launch/<execution_id>.json`，由 runner 读写，写入时用现有的 Todo 锁。
调用 Orca 期间不持有锁。每次执行同时只允许一条未结束的启动记录。

记录里存：计划摘要、仓库路径、起点、Agent、worktree 名称、随机标记、启动 Agent 用的操作 ID、当前阶段、返回的路径。
随机标记同时写进 worktree 名称和 `--comment`。

| 情况 | 处理 | 备注 |
| --- | --- | --- |
| Orca 没运行 | 写记录之前就查出来，直接拒绝 | 不自动打开 Orca |
| Orca 明确返回失败 | 记为失败，可以改正后重来 | 只认 `repo_not_found` 和 `invalid_argument`；其他错误按「结果不明」处理，包括中途的 `runtime_unavailable` |
| 建 worktree 时超时或回复丢失 | 记为结果不明；再次运行 `prepare` 时**先按标记查找，不新建** | — |
| 查到 1 个 | 核对仓库、起点，并确认检出已完成（没有改动）后接着用 | Orca 可能还在检出文件，此时先停下，稍后再试 |
| 查到 0 个 | 停下并说明；用户确认没有建成后，在请求里用 `abandon` 写明旧编号和用户决定，才能重来 | 可能只是还没建完；启动 Agent 结果不明时同样处理 |
| 查到多个，或列表被截断 | 停下，列出路径让用户判断 | 不自动删除 |
| 启动 Agent 时回复丢失 | 用原操作 ID、相同参数重试 | Orca 返回原结果 |
| Orca 在两次尝试之间重启过 | 先查这个 worktree 里有没有 Agent；查不清就停下 | `runtimeId` 变了即视为重启过，见 §2.4 |

## 6. 第二步的范围与验收

| 验收项 | 结果 | 备注 |
| --- | --- | --- |
| 计划未确认、已暂停、摘要不一致时，Orca 一次都没被调用 | 通过 | 自动测试，假的 `orca` 程序记录调用次数 |
| 回复丢失后重试，只有一个 worktree、一个 Agent | 通过 | 自动测试；真实 Orca 上也各丢了一次回复，都找回了原结果 |
| 查到 0 个或多个时停下 | 通过 | 自动测试 |
| 绑定的不是这个 worktree 时，`start` 拒绝 | 通过 | 自动测试；负责人、机器、计划不一致和取消请求同样拒绝 |
| Orca 重启后不盲目重发启动请求 | 通过 | 只有自动测试，没有重启用户的 Orca |
| core 里没有 Orca 和 Agent 名 | 通过 | 加进了包边界测试 |
| 真实 Orca 完整跑一遍 prepare → bind → start | 通过 | 2026-12-22，macOS，Orca 1.4.281，Codex，临时仓库和临时数据目录 |

真实演练里，Codex 回复了只写在计划里的 `BRIDGE-OK`，说明它读到了计划，而不只是提示词。
它没有改文件，工作区内容仍与起始候选一致，Todo 也没有因为 Agent 的 `done` 而改变。
Claude Code 没有走完整流程：它会停在权限确认框，要由用户本人处理。

自动测试在 `packages/runner/test/orca-workspace.test.mjs`，在 Linux 和 macOS 上都通过；Windows 跳过。
测试用的仓库、worktree 和 Orca 注册记录已删除，Codex 留下 1 份测试会话记录没有动。

不做：Orca 任务编排（L3）、插件面板（L2）、替换 Remediate（L1′）、自动清理 worktree、GitLab（现有 `bind` 只支持 GitHub）。

## 7. 用户的决定

2026-12-22 用户认可设计，原话是「都按建议」，三个问题都选 A。下面保留当时的背景和选项。

### 问题 1：是否接受 Agent 在 Orca 里以完全放开的权限运行？（已决定：A）

背景：§2.3 实测，Orca 启动的两个 Agent 都跳过了权限确认。worktree 只是隔开了代码目录，
Agent 仍然能改电脑上的其他文件、联网、执行 `git push`。contribbot 的计划范围只能在事后检查 worktree 里的改动，拦不住这些。
Provider 层设计的 D4 要求后台自动运行的 worker 必须有系统沙箱，Orca 达不到。

| 选项 | 影响 | 备注 |
| --- | --- | --- |
| **A. 接受，每次启动前明确提示（建议）** | 只用于你自己发起、能在 Orca 里看到的会话；后台自动修复仍然必须有沙箱 | Claude Code 首次需要你在 Orca 里亲自处理确认框 |
| B. 你先在 Orca 设置里改成需要确认，再使用 | 更安全，但 Agent 会经常停下来等你 | contribbot 不改你的设置；它也无法可靠判断你改没改 |
| C. 不接受 | L1 只做到建 worktree 和绑定，Agent 由你手动启动 | 少了自动带上任务上下文这一步 |

### 问题 2：是否同意拆成「建 worktree → 绑定 → 启动 Agent」？（已决定：A）

背景：做完标准里写的是一条命令建 worktree 并启动 Agent。实测发现这样 Agent 会先于绑定开始工作，起始快照可能不干净。

| 选项 | 影响 | 备注 |
| --- | --- | --- |
| **A. 拆开（建议）** | 起始快照一定在 Agent 动手之前；多两次本地命令，由主 Agent 执行，你不用多操作 | 两步路径已实测 |
| B. 保持一条命令，在提示词里要求 Agent 先绑定再动手 | 命令更少，但全靠 Agent 遵守 | 没守住时，事后看不出来 |

### 问题 3：项目没在 Orca 注册时，要不要由 contribbot 自动注册？（已决定：A）

背景：Orca 只能给已注册的仓库建 worktree，而你的 Orca 目前只注册了 `~`，所以每个项目第一次用都会遇到。
注册会在 Orca 侧栏里多出一个项目，属于改动你的 Orca。

| 选项 | 影响 | 备注 |
| --- | --- | --- |
| **A. 不自动注册，给出准确命令，你同意后再执行（建议）** | 每个项目只需一次 | 符合「不改用户的 Orca 设置」 |
| B. 自动注册 | 少一步，但会在你没注意时改动 Orca | — |
