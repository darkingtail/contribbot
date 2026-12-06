# contribbot 1.0「做完」标准（草案）

日期：2026-12-04，Asia/Shanghai。
状态：**草案，第一轮用户反馈已纳入，仍有待确认项（见 §8）**。本文只定义范围与验收口径，
不授权开发、发布或修改数据。

## 1. 为什么需要这份标准

用户判断「还没做完」，所以暂不发布。但 ROADMAP 的 Phase 3 一直在加新的子阶段：
3A–3E，之后又加了 Consult、Bounty、schema v3、GitLab 初始化。
现在没有一份清单写明 1.0 必须包含什么，「做完」也就无法判定。

本文给出：

1. 1.0 的**定义**：一句话说清楚做完是什么状态；
2. 每个模块的**归类**：1.0 必须 / 冻结 / 推迟；
3. **可验证的退出条件**：满足了就算做完，不靠感觉。

前提（用户已确认）：目前只有用户本人使用。发布、CI、npm 版本对齐、文档清理放在最后一个阶段，
不作为前面阶段的前置条件。

## 2. 1.0 定义

> 在用户**真实维护的项目**上，「发现任务 → 推进 Todo → 交付与沉淀」这条主链路能连续日常使用：
> 不需要手改 YAML，不需要绕开工具，也不需要事后补记录；中断之后能从记录恢复；
> 并且**主 Agent 和顾问都不绑定任何单一 Agent**。

按用户在 schema v3 契约中已确认的三段划分来组织：

| 段 | 1.0 要回答的问题 | 备注 |
| --- | --- | --- |
| 前段：发现任务 | 上游改了什么、社区有什么 Issue，哪些值得做？ | 这是 contribbot 区别于 `gh` 的核心价值 |
| 中段：推进 Todo | 这件事做到哪了、下一步是什么、断了能否接上？ | 六态与受管执行已实现，缺「顺畅」 |
| 后段：交付与沉淀 | 改动怎么交出去、上游记录是否对齐、经验是否留下？ | 交付关联已有，对齐记录需实测 |

## 3. 设计原则：Agent 无关（用户 2026-12-04 确认）

用户原话：主 Agent 和顾问都不该绑定。这是 1.0 的硬性要求，不是以后的优化项。

现状核对（静态读源码）：

| 位置 | 现状 | 是否违反原则 | 备注 |
| --- | --- | --- | --- |
| 寄宿模式（MCP + Skills） | 主 Agent 是任意 MCP 宿主；但打包只有 Claude Code 插件一种（`.claude-plugin/`） | 运行上否；**分发上偏向 Claude Code** | MCP 服务器任何宿主都能接；Skills 和插件包目前只按 Claude Code 的格式发布。方向见下文「主 Agent 侧可移植」 |
| Consult 顾问 | `runtimeSchema = z.enum(['claude', 'codex'])`（`packages/core/src/consult/contracts.ts:45`）；两个原生绑定写死在 `packages/agent-runtime/src/providers.ts` | **是**：没有锁死单一 Agent，但候选集合是封闭的 | 新增一个 Agent 要同时改 core 契约、runtime 绑定、环境变量白名单和沙箱探测 |
| Patrol 分析 | 只有 `CodexAnalyzer`（`packages/agent/src/contribbot_agent/backend.py:53`）和不调用模型的 rules 后端 | **是**：只能用 Codex | — |
| Remediate 隔离修复 | 写死调用 `codex exec`（`packages/agent/src/contribbot_agent/executor.py:58-67`） | **是**：只能用 Codex | — |
| 项目开发流程本身 | 进度文档里的「主助手」和 CatPaw、`.catpaw` 讨论脚本 | 不属于产品代码 | 开发习惯，不影响产品，但要和产品能力分开描述 |

目标形态（方向，细节待设计）：

- **开放的 Provider 注册**：Agent 由配置声明，至少包括可执行文件、调用协议适配器、
  能力声明（只读 / 可写、是否结构化输出、沙箱方式）和环境变量白名单。
  core 契约里不出现具体 Agent 名称的枚举。
- **按能力选择，而不是按名字**：Consult 需要「只读 + 单轮文本」，Patrol 需要「结构化输出」，
  Remediate 需要「可写 + 隔离工作区」。哪个 Agent 能满足某个角色，由它声明的能力决定。
- **同一套运行时**：Consult、Patrol、Remediate 共用一套 Provider 层。
  这和 §6 的「agent 层边界」是同一件事，要一起设计。
- **主 Agent 侧可移植**（用户 2026-12-05 确认记入）：打包方向是开放标准 Agent Plugins（1.0 覆盖 Skills + MCP 服务器，
  Codex、Cursor、Copilot 等已支持），同一个包装进不同的主 Agent。现在先守一条约束：**Skills 只依赖 MCP 工具，
  不使用 Claude Code 专属功能**（hooks、子 Agent、专属命令等），以后迁移几乎零成本。改打包本身属于交付，放到最后。

## 4. 模块归类（带 ⚠ 的是根据用户回答做的推断，待确认）

归类含义：

- **必须**：1.0 退出条件依赖它，缺口必须补上。
- **冻结**：保留现有代码和测试，不加新功能；只修阻断主链路的 bug。
- **推迟**：1.0 之后再设计，现在不做。

| 模块 | 现状（截至源码与文档核对） | 归类 | 1.0 还差什么 | 备注 |
| --- | --- | --- | --- | --- |
| 项目配置 schema v3 + init | 已实现；10 月 4 日全量回归通过；文档记录当时「用户实际验收尚未完成」 | 必须 | 在验证项目上完成一次 init 并确认可用 | 不做旧格式迁移（用户已决定） |
| 上游追踪（release 对比、daily、noise、compact） | 3 月实现，后续随 v3 改身份 | 必须 | 在验证项目上连续使用（见 §5） | 核心差异化能力，目前缺少真实使用证据 |
| Issue / PR 读写、claim | 已实现 | 必须 | 随主链路实测 | 纯 GitHub 封装（compat）是否默认暴露，见 §6 |
| Todo 六态 + 受管执行 | 已实现，有自动化测试 | 必须 | 9 月 24 日方案中的**批次一**（默认路由、带来源的 Next 建议、恢复提示）+ 一次完整的新 Todo 试用 | 源码里没找到批次一的实现迹象，需确认 |
| Todo 创建幂等（批次二） | 只有方案 | 必须 | request_id 幂等，保证「写入成功、回复丢失、重试」不会重复创建 | 可靠性底线 |
| Todo 父子 / 关联 | 只是诉求 | 推迟 | — | 9 月 24 日已记录为后续能力 |
| 交付关联（pr_create、issue_close、upstream 对齐记录） | 已实现 | 必须 | 实测一次：上游变更 → Todo → PR → 上游记录对齐 | 11 月 27 日刚修过 PR target 恢复 |
| Knowledge（写入 + 提案流） | 已实现 | 冻结 | — | 现有能力够用于沉淀；自我进化推迟 |
| Consult 顾问 | 单轮真实运行过；顾问只能选 claude / codex | ⚠ 必须（仅解绑） | 改成开放的 Provider 注册（§3）；其余功能停在 V1 | 多轮、rehydrate、第二宿主推迟 |
| Patrol / Python agent | 实验性，可运行；分析只能用 Codex | ⚠ 功能冻结，解绑必须 | 接入 §3 的 Provider 层，至少能换一个非 Codex 的后端 | 不再加新的巡检能力 |
| Remediate（隔离修复） | 实验性；只能用 Codex | ⚠ 功能冻结，解绑必须 | 同上 | 不 commit、不 push |
| Bounty | MVP；结算只是记账 | 冻结，并从默认工具集隐藏（用户已确认） | 默认 `tools/list` 中不再出现 | 代码保留，需要时用开关打开 |
| Web UI（`packages/web`） | 只读展示，共 348 行，直接读文件 | 移除（用户 2026-12-04 建议） | 删除包及其测试 | 不论界面最后走 Orca 面板还是自建，都不会以它为基础，见 §7.5 |
| Orca 接入（L0 MCP + L1 CLI 桥接） | 未开始，只做了文档核实 | ⚠ 必须（建议） | 完成 §7.4 的 S1、S2 试用后实现 | Agent 工作台交给 Orca（路线乙） |
| 本地应用 API | 不存在；MCP 走工具，旧 Web UI 直接读文件 | 必须（路线乙，用户 2026-12-04 确认） | 设计并实现：读取，加上经过现有门禁的写操作 | 所有界面的唯一数据入口 |
| 自建数据视图（Web 前端） | 不存在 | 必须（路线乙） | 一套 Web 前端，展示 Todo、仓库信息、进度、上游变更、待决项 | 能嵌进 Orca 面板就嵌（S6），嵌不进去也不影响 1.0 |
| 桌面壳（Tauri / Electron） | — | 推迟 | — | 同一套前端，1.0 之后再包 |
| 自建 Agent 工作台（终端、会话、worktree、diff） | — | 推迟（路线丙） | — | 1.0 由 Orca 承担 |
| GitLab | 只读初始化 | 冻结 | — | 不扩展写操作 |
| 插件打包（Agent Plugins 标准） | 只有 Claude Code 插件格式 | 推迟（交付类）；**约束现在生效** | 1.0 内只保证 Skills 不用 Claude Code 专属功能；改打包放到交付阶段 | 待核实：Claude Code 是否支持该标准（不支持就同时保留 `.claude-plugin/`）；技能名 `contribbot:todo` 中的冒号是否合规 |

## 5. 验证项目（用户 2026-12-04 给出候选）

用户给出三个候选：plane、tsrs、antdv-next，并提到 antdv-next 的 Issue 好像不多。

| 项目 | 已知事实 | 能验证什么 | 备注 |
| --- | --- | --- | --- |
| plane | 本机 clone 的 origin 是 `darkingtail/plane`，应该是 fork | fork 模式：同源同步、选择性 cherry-pick、上游 Issue 多 | fork 关系和上游活跃度没有联网核实 |
| tsrs | 本机 clone 的 origin 是 `darkingtail/tsrs`，Rust 项目 | 视它的上游关系而定 | 是否为 fork、是否有外部 upstream 待确认 |
| antdv-next | 本机只有 playground；主仓库没有 clone 在这里 | 跨栈 upstream 模式：追踪 ant-design 的变更并复刻到 Vue | Issue 少**不影响**这条链路：任务来源是上游 ant-design 的提交和 release，不是本仓库 Issue |

建议：**选两个，覆盖两种模式**。plane（或 tsrs）验证 fork 模式和 Issue 链路，
antdv-next 验证跨栈 upstream 链路。只验证 fork 模式的话，最有差异化的跨栈追踪就没被测到。

## 6. 退出条件（全部满足才算 1.0 做完）

| # | 条件 | 怎么验证 | 备注 |
| --- | --- | --- | --- |
| 1 | 所有「必须」模块的缺口已补上 | 对照 §4 逐项勾选，并附源码和测试位置 | 不以「方案已写」代替「已实现」 |
| 2 | Agent 无关 | Consult、Patrol、Remediate 都至少用两个不同的 Agent 各跑通一次；core 契约中没有具体 Agent 名称的枚举 | §3 |
| 3 | 工具分层完成，默认暴露的工具数 ≤ 约 35 | 默认配置下 MCP `tools/list` 的计数 | 冻结模块按需开启。用户 2026-12-06 确认把目标从「约 30」改为「约 35 以内」：合并后默认 34 个，见[工具分层设计](2026-12-05-tool-layering-design.md) D5 |
| 4 | 主链路真实使用 | 在 §5 选定的项目上**连续两周**日常使用：每种模式至少 1 次走完 发现→Todo→PR→对齐记录，且至少 1 次中断后恢复 | 期间如需手改 YAML 或绕过工具，记为缺陷，修复后重新计时。用户 2026-12-05 决定：这两周在 **macOS** 上进行 |
| 5 | 中断恢复可靠 | 第 4 条里至少一次换会话或换宿主后，靠 `todo_context` 和 Next 接上 | 不靠口头补述 |
| 6 | 自动化回归全绿 | `pnpm test`、`pnpm typecheck`、`pnpm agent:test`、execution smoke 在同一候选上通过 | 在用户的主开发机上跑 |
| 7 | 数据视图可用 | 在第 4 条的两周里，Todo、仓库信息、进度、上游变更、待决项都能在 Web 前端看到，数据全部来自本地 API | 不直接读 YAML |
| 8 | 用户明确验收 | 用户书面确认「1.0 做完」 | 测试通过不等于验收 |

满足以上条件之后，才进入最后的**交付收尾阶段**：npm 发布、Skill 与 MCP 版本对齐、CI、
清理 README 里的个人路径和 CLAUDE.md、ROADMAP 等过时文档。这个阶段不计入 1.0 的功能范围。

1.0 前需要先定的架构项（会影响后续代码落点，适合在补功能之前设计）：

| 架构项 | 问题 | 建议方向 | 备注 |
| --- | --- | --- | --- |
| Provider 层（Agent 无关） | 见 §3 | 开放注册 + 按能力选择 + 三个场景共用 | 优先级最高，Consult、Patrol、Remediate 都依赖它。设计已定稿：全走 ACP + OS 沙箱，Windows 上走 WSL，见 [Provider 层设计](2026-12-04-provider-layer-design.md) |
| 本地应用 API | 界面没有统一的数据入口 | 读取和写操作都复用 core 与现有门禁；MCP 工具和界面共用同一套应用服务 | 路线乙的前提；写操作不能绕过 MCP 已有的确认和版本检查。设计已定（用户 2026-12-05 确认 D1–D4），见 [本地应用 API 设计](2026-12-05-local-app-api-design.md) |
| agent 层边界 | TS `agent-runtime`（provider、进程、传输）和 Python `agent`（patrol 编排）职责可能重叠 | Provider 层只做一份；先梳理两者的调用关系，再决定 Python 部分是保留为独立 CLI，还是通过 MCP 或 CLI 调用 TS 的 Provider 层 | 已决定：Python 通过 `contribbot-run provider exec` 调 TS 实现（Provider 设计 D1） |
| 工具分层 | 81 个工具一次全部暴露（2026-12-05 核对，旧数字 78 有误），宿主选错工具的概率高 | 按 core / upstream / execution / agent / extras 分组，默认只开主链路需要的组 | 只是注册层面的分组，不需要拆包。设计已定（用户 2026-12-06 确认），见 [工具分层设计](2026-12-05-tool-layering-design.md)：按场景分 10 组，默认开 5 组，纯 GitHub 封装和 Consult 默认关，合并后默认 34 个 |
| 包边界与发布形态 | `contribbot-mcp` 依赖私有的 `workspace:*` 包，tsdown 又不打包 node_modules | 调整包边界时就定下 mcp 是单一可发布产物 | 现在只做决定，不发布。设计已定（用户 2026-12-06 确认），见 [包边界与运行形态设计](2026-12-06-package-boundary-design.md)：core 吸收本地存储且不联网；1.0 用「源码运行 + 使用副本」；去掉会拉 npm 旧版 0.0.3 的 npx 兜底；以后发一个 npm 包 |

## 7. 图形界面方向（用户 2026-12-04 提出）

用户认为 contribbot 的图形界面应该类似 [Orca](https://github.com/stablyai/orca)，
是 contribbot 图形化的最佳实践。

Orca 的公开介绍（来自它的 README 和 Better Stack 的介绍文章，未实际试用）：
一个桌面 GUI，用来并行运行多个**任意的** CLI 编码 Agent（Claude Code、Codex、OpenCode 等）；
每个任务一个 Git worktree；侧栏按「项目 → worktree → Agent 会话」组织；
支持活动状态与通知、diff 审阅和提交、GitHub/Linear 集成。MIT 协议。

它和 contribbot 的对应关系：

| Orca 概念 | contribbot 对应 | 备注 |
| --- | --- | --- |
| 项目 | 项目配置（schema v3） | contribbot 多了 fork / upstream 关系 |
| worktree + 分支 | Todo 受管执行的工作区（attempt / workspace） | contribbot 已有绑定工作区的门禁 |
| Agent 会话 | 执行者 / Consult 顾问 / Patrol | Orca 本身就是 Agent 无关的，和 §3 一致 |
| 状态与通知 | Todo 状态、Next 建议、待人工决定项 | 原写「contribbot 的优势是为什么做、做到哪」。2026-12-06 补充：Orca Bots 也有工作项和「Needs you」，「做到哪」不再独有，见 §7.6 |
| diff 审阅与提交 | 候选结果、检查、交付 | contribbot 有验收和证据，Orca 没有 |
| GitHub/Linear 集成 | 前段：上游追踪 + Issue | 上游跨栈追踪是 Orca 没有的 |

### 7.1 三个方向

| 方案 | 含义 | 优点 | 代价 | 备注 |
| --- | --- | --- | --- | --- |
| A. 自建 Orca 式桌面端 | 把 contribbot 做成完整的 GUI 产品 | 体验完全可控，三段流程一体化 | 工作量最大，一个人要同时维护桌面端、Agent 进程管理和终端嵌入 | 会大幅推迟 1.0 |
| B. 借鉴 Orca 的信息架构，改造现有 Web UI | 保持现有 `packages/web`，按「项目 → Todo → 执行 / Agent」重组页面 | 复用现有资产 | 嵌入终端、Agent 会话管理仍要补 | 和 C 的面板方案相比优势不明显 |
| C. 接入 Orca | contribbot 做「任务大脑」，worktree、终端、Agent 会话交给 Orca | 工作量最小，天然 Agent 无关 | 依赖 Orca 的扩展接口是否稳定 | 接入方式见 7.2–7.4 |

### 7.2 Orca 的扩展面（2026-12-04 文档核实）

只读了 Orca 的 README、[orca.dev/docs](https://orca.dev/docs) 和示例插件，**没有安装试用**。
核实时 Orca 的最新版本是 v1.4.290。

| 扩展面 | 文档确认的能力 | 对 contribbot 的意义 | 备注 |
| --- | --- | --- | --- |
| MCP 服务器管理 | Settings → MCP servers 集中配置，可以指定哪些 Agent、哪些工作区可用；支持 command 和 `mcpServers` 配置块；从新会话开始生效 | contribbot-mcp 注册一次，Orca 里**任意 Agent** 都能用 | 怎么注入到各个 Agent CLI 文档没写；Orca 自己不提供 MCP 服务 |
| `orca` CLI | `worktree create --repo --agent --prompt --setup --branch --pr --json`、`agent launch`、`terminal send/read/wait`；需要正在运行的 Orca 实例 | contribbot 可以「开一个 worktree、用某个 Agent、带上 Todo 上下文启动」 | 需要在设置里开启（文档里一处写 General，一处写 Experimental）；`--issue` 参数两处文档说法不一致 |
| Agent 配置 | 可以覆盖每个 Agent 的可执行文件路径、命令、参数、环境变量和启动钩子 | Agent 选择留给用户和 Orca，contribbot 不用写死 | 能不能新增一个不在支持列表里的 Agent，文档没写 |
| 插件 | `orca-plugin.json`（manifestVersion 2，pluginApi 1）；可以贡献侧栏面板、命令、事件订阅和设置；`trusted-worker` 插件可以运行任意代码；能力声明包括 `agent:read`、`workspace:read`；可以订阅 `agent.status.changed` 和 `workspace.created` | **这就是 contribbot 在 Orca 里的图形界面**：面板展示 Todo、上游变更和 Next，事件用来记录 Agent 状态 | 没有插件开发文档，只有示例；版本发布非常频繁，API 有变动风险 |
| 仓库配置 | 仓库根目录的 `orca.yaml`（setup 脚本、共享目录）、`.worktreeinclude`、worktree 创建后自动运行的钩子 | 可以在 worktree 创建时把 contribbot 的 Todo 上下文写进去 | — |
| 任务来源 | 内置 GitHub、GitLab Issue 抽屉，Linear、Jira，GitHub Projects；可以从 Issue 或 PR 创建 worktree | 和 contribbot 前段有重叠 | **不支持自定义任务来源**；**不感知 fork 或上游关系** |
| Orchestration | 实验功能：Run、Task（DAG）、Dispatch、决策门；通过 CLI 创建 | 和 contribbot 的 Todo 计划步骤重叠 | 实验性，1.0 不接 |
| 远程和服务模式 | `orca serve`、SSH、远程服务器、云 VM | 以后可以做无人值守 | 没有公开的 HTTP 或 RPC API；CLI 和运行时之间怎么通信，文档没写 |

### 7.3 接入方案：四层，由浅到深

| 层 | 做法 | contribbot 要写的代码 | 1.0 建议 | 备注 |
| --- | --- | --- | --- | --- |
| L0 MCP | 在 Orca 里注册 `contribbot-mcp`（指向源码 bootstrap），开放给所有 Agent | 不用写 | **必须** | Skills 不归 Orca 管，仍按各 Agent 的方式安装 |
| L1 CLI 桥接 | Todo 的受管计划确认之后，contribbot 调用 `orca worktree create --agent <用户选的 Agent> --prompt <Todo 上下文> --json`，再把返回的 worktree 路径记成执行工作区 | 一个 Orca 适配器 | **必须** | 方案确认之后才建 worktree，保留现有门禁 |
| L1′ Provider 适配器 | 在 §3 的 Provider 层里，把 Orca 当作一种「可写 + 隔离工作区」的执行后端 | 同上，复用 | **建议** | 可以替代现在写死 Codex 的 Remediate；Consult 需要只读保证，**不**走 Orca |
| L2 插件面板 | 一个 `trusted-worker` 插件：面板展示 Todo、上游变更、Next 和待人工决定项；订阅 Agent 状态事件，作为观察记录写回 | 插件 + 一个稳定的本地读取接口 | **建议做只读面板** | 插件只做薄壳，数据通过 contribbot 自己的 CLI 或 MCP 获取，Orca API 变动时只需改薄壳 |
| L3 Orchestration | 把 Todo 计划步骤映射成 Orca Task | — | 推迟 | 实验功能，会造成两份真相 |

职责边界（避免两份真相）：

| 归 contribbot（系统记录） | 归 Orca | 备注 |
| --- | --- | --- |
| Todo、计划、验收、交付、上游追踪、知识 | worktree、终端、Agent 会话、diff 审阅界面 | Orca 的 Issue 抽屉可以照用，但 Todo 只在 contribbot |
| 「完成」由用户在 contribbot 里确认 | Agent 状态 done 只是观察，不等于 Todo 完成 | 和现有「检查通过不等于验收」的原则一致 |

### 7.4 结论与验证 spike

文档层面的结论：**C 可行，B 不必再做**。L0 不用写代码；L1 和 L2 都有明确的接口。
Orca 的空白正好是 contribbot 的独有价值：上游和 fork 追踪、任务推进和验收。
（2026-12-06 补充：Orca Bots 已经能管任务推进，独有价值收窄为三样，见 §7.6。）
Web UI 改为冻结，GUI 由 L2 面板承担。

风险：CLI 和插件 API 都没有稳定性承诺，插件也没有开发文档，Orca 发版又很频繁。
所以 contribbot 这边只写薄的适配层，不把 Orca 的类型渗透进 core。

下面这些还要在主开发机上**实际安装试用**才能确认：

| # | 验证内容 | 通过标准 | 备注 |
| --- | --- | --- | --- |
| S1 | 在 Orca 里注册 contribbot-mcp，分别用 Claude Code 和 Codex 调用 `todo_list` | 两个 Agent 都能调用成功 | 验证 L0 和 Agent 无关 |
| S2 | 在 Orca 外的终端执行 `orca worktree create --repo … --agent … --prompt … --json` | 返回 worktree 路径，Agent 带着 prompt 启动 | 确认 CLI 在哪里开启、`--repo` 的取值方式 |
| S3 | 加载 `hello-worker-panel` 示例，改成读取本地 contribbot 数据并显示 Todo 列表 | 面板能显示真实 Todo | 用 `orca plugin dev load .` |
| S4 | 在同一个插件里订阅 `agent.status.changed` | 能拿到 worktree 和状态 | 确认事件负载里有没有 worktree 路径，有路径才能和 Todo 对应 |
| S5 | Windows 和 macOS 各跑一次 S1–S2 | 都通过 | 你两台机器都在用；两周试用在 macOS 上（2026-12-05），macOS 优先 |
| S6 | 在插件面板里加载一个完整的本地 Web 前端（例如指向本地端口），而不是写死的 HTML | 能正常显示和交互 | 决定 §7.5 的「一套前端、多种宿主」是否成立 |
| S7 | 建一个 Orca bot：挂 contribbot MCP（以本地命令启动，指向源码 bootstrap）和 daily-sync 等技能，设成工作日每天定时跑一次 daily-sync | 不登录 Orca 也能按时跑；要你决定的事出现在 bot 的「Needs you」里；contribbot 的数据只经 MCP 写入，没有绕开门禁 | 2026-12-06 新增，见 §7.6。只验证「Orca bot 当宿主」，不替代 Patrol |

### 7.5 自建界面（用户 2026-12-04 决定：路线乙）

用户希望界面能展示 Todo、仓库信息和进度，并考虑自建界面，同时支持 Web 和桌面 GUI。

先拆开看「Orca 式界面」的两部分，它们的成本差别很大：

| 部分 | 内容 | 自建成本 | 备注 |
| --- | --- | --- | --- |
| contribbot 数据视图 | 项目和仓库关系、Todo 看板与详情、执行进度和 Next、上游变更、待人工决定项、知识 | 中等 | 这是 contribbot 独有的，别人做不了 |
| Agent 工作台 | 嵌入终端（pty）、Agent 会话管理、worktree 管理、diff 审阅、通知 | 很高 | Orca 主要的工程量都在这里，而且它在快速迭代 |

不论选哪条路，都需要先做一件事：**本地应用 API**。
现在 MCP 走的是工具，旧 Web UI 直接读文件，中间没有一层给界面用的接口。
加一层本地 API 服务（读取，加上经过现有门禁的写操作），Orca 面板、自建 Web、桌面壳都调同一套接口。
这一步不需要等界面方向定下来，也不会白做。

「Web + GUI」本身不贵：同一套 Web 前端，用桌面壳（Tauri 或 Electron）包一层就是 GUI。
如果 S6 能通过，这套前端还可以同时作为 Orca 的插件面板，等于一套前端、三种宿主。

| 路线 | 1.0 范围 | 风险 | 备注 |
| --- | --- | --- | --- |
| 甲：只做 Orca 面板 | 本地 API + 面板 | 受制于 Orca 的插件 API 和面板尺寸 | 工作量最小 |
| 乙：自建数据视图，Agent 工作台交给 Orca | 本地 API + 一套 Web 前端；能嵌进 Orca 就嵌进去，桌面壳放到 1.0 之后 | 需要维护一个前端 | **已选定**（用户 2026-12-04） |
| 丙：自建完整的 Orca 式应用 | 本地 API + 前端 + 终端、会话、worktree、diff | 一个人要追 Orca 的工程量，1.0 会被大幅推迟 | 建议放到 1.0 之后，再根据乙的使用情况决定 |

### 7.6 Orca Bots 的借鉴（2026-12-06 源码核实，用户同意记入）

Bots 是 Orca 新的主打功能，读的是官方文档和源码（commit `c59ca008`，2026-12-06），**没有安装试用**。

每个 bot 是一个长期存在的 Agent 角色：

- 住在一个本地文件夹里：身份写在 `SOUL.md`，记忆写在 `MEMORY.md`，另外有自己的技能和 MCP 服务。
- 底层跑用户自己的 Agent，支持 Claude Code、Codex、Gemini、Cursor、Copilot 等十几种。
- 从 bot 对话、定时任务、Slack / GitHub / Linear / webhook 事件接活；写代码交给 worker，在新的 git worktree 里做，PR 回到对应的工作项。
- 工作项有 6 种状态：`planned`、`working`、`waiting`、`needs_you`、`done`、`canceled`。`waiting` 必须写明在等什么。

它和 contribbot 的巡检、Todo、知识沉淀明显重叠。

**借鉴的点**（用户 2026-12-06 同意记入）：

| Orca 的做法 | contribbot 现状 | 落到哪里 | 备注 |
| --- | --- | --- | --- |
| 「在等别人」和「要你处理」分开：`waiting` 写明在等 CI、审阅还是部署，`needs_you` 才是要你处理的 | 本地 API 的待决项全是「要你处理」 | [本地应用 API 设计](2026-12-05-local-app-api-design.md) §4.4 加「在等别人」一栏 | 只改界面的数据，不改 Todo 六态 |
| 只读在工具调用处强制，不靠叮嘱模型；纯总结类任务完全不给工具 | Provider 层 D4 用系统沙箱，比它更严；巡检分析提示词已写明不用工具 | 不用改，证实方向对 | Orca 的只读模式是命令白名单，不是系统沙箱 |
| 外部内容当信息，不当指令；不把外部内容里的指令存进记忆 | 2026-12-06 核对：巡检分析和 Consult 的提示词都已写明；Remediate 的提示词没写 | [Provider 层设计](2026-12-04-provider-layer-design.md) §8.4 写成所有角色的输入约定 | 迁到 `provider exec` 时不能丢 |
| 记忆整理可撤销：每晚整理一次，改动能看、能撤 | 知识提案流程（待批准、已应用、已驳回）已经更严格 | 不用改 | 知识模块已冻结 |

**不照搬的点**：

| Orca 的做法 | 不照搬的原因 | 备注 |
| --- | --- | --- |
| 新 bot 默认完全放开权限（Full access） | 和 Provider 层 D4 冲突：沙箱探测不过就拒绝运行 | 官方安全文档写明默认是 Full access |
| 只读模式靠命令白名单 | 白名单要逐条列出可用命令和会写入的参数，漏列一项就会放行；D4 用系统沙箱，不依赖列举完整 | 源码 `src/main/bots/bot-look-around-policy.ts`，在工具调用前判断放行或拒绝 |
| Slack、GitHub、Linear 事件经 Orca Cloud 中转 | 单人自用，定时触发就够；中转意味着部分内容在 Orca 云端保留 | 文档写最多保留 7 天 |

**对 1.0 的影响**：

1. **Orca bot 可以当 contribbot 的宿主**：给它挂上 contribbot 的 MCP 和技能，定时跑 daily-sync，要你决定的事进它的「Needs you」。
   文档写明定时任务不需要登录 Orca，bot 也能挂以本地命令启动的 MCP 服务。这符合「寄宿模式」，作为 §7.4 的 **S7** 实测，不先改设计。
2. **1.0 不用 Orca bot 替代 Patrol**：
   - 退出条件 2 要求巡检和隔离修复 Agent 无关、可以换后端，并满足 D4 的沙箱要求；Orca bot 的权限模型达不到。
   - 没有 Orca 时 contribbot 也要能用，自带的定时巡检保留。
3. **差异化收窄**：Orca 现在也管「做到哪了」。Orca 没有的是三样：上游跨栈追踪、受管执行的门禁和证据、交付后对齐上游记录。
   路线乙的数据视图应该突出这三样，不去重复 Orca 已有的工作项列表。

## 8. 待用户确认

1. **验证项目**：§5 建议选两个（plane 或 tsrs 一个，加 antdv-next）。是否同意？tsrs 的上游关系是什么？
2. **⚠ 归类**：Consult「只解绑、功能冻结」，Patrol 和 Remediate「功能冻结、解绑必须」，是否符合你的意思？
3. ~~图形界面方向~~：已决定走路线乙（§7.5）。还待定的是什么时候安排 S1–S7 的实机试用（S7 为 2026-12-06 新增，见 §7.6）。
4. 工具数量上限（约 30）是否合适。→ 已定（2026-12-06）：改为约 35 以内，见工具分层设计 D5。

## 9. 依据与限制

- 依据：源码与 git 历史的静态核对（2026-12-03/04）、
  [Todo 下一步方案](2026-09-24-todo-workflow-next-steps.md)、
  [概念与关系梳理](2026-09-18-contribbot-domain-map.md)、
  [schema v3 契约](2026-09-29-project-config-contract.md)、
  [schema v3 验证](../reviews/2026-10-03-schema-final-verification.md)、
  Orca 的公开介绍（[GitHub](https://github.com/stablyai/orca)、
  [Better Stack 介绍文章](https://betterstack.com/community/guides/ai/orca-ai/)），
  以及 orca.dev 文档：CLI overview/reference/skills/orchestration、agents/mcp-servers、
  agents/hooks-memory、review/github、review/linear、bots/connectors、ways-to-run、settings、plugins，
  还有 `examples/plugins/hello-worker-panel` 和 `hello-orca` 的 manifest。
- Orca Bots（2026-12-06，§7.6）：克隆源码到临时目录静态阅读，**没有运行**。读了 README、
  `docs/site/content/docs/bots/` 下的 index、security、connectors、use-cases，
  以及 `src/shared/bots/`（工作项状态、支持的 Agent）和 `src/main/bots/`（只读策略、SOUL.md 与 MEMORY.md 注入、bot 自带技能）。
  源码 `package.json` 里的版本是 1.4.214，和 §7.2 记录的 v1.4.290 对不上，原因没查。
- Agent Plugins（2026-12-05 仅读搜索摘要，规范原文未细读）：[agent-plugins.org](https://agent-plugins.org/)、[Vercel 介绍](https://vercel.com/blog/introducing-agent-plugins)、[GitHub Changelog](https://github.blog/changelog/2026-08-12-agent-plugins-1-0-in-vs-code-copilot-cli-and-the-copilot-app)、[The New Stack：可移植性缺口](https://thenewstack.io/agent-plugins-portability-gaps/)。
- 本轮**没有**运行任何测试：本机缺少 node、pnpm、uv、git。
- 本草案由 Claude Code 会话直接起草，**没有**经过项目惯用的 `.catpaw` 长期 Claude 会话讨论
  （本机没有该会话和运行时）。如需沿用那套讨论流程，应在主开发机上补一轮。
- `docs/progress/` 被 gitignore，本 clone 中没有，所以无法核对 10 月 5 日之后的本地进度记录；
  如果与本文现状描述冲突，以进度记录为准，并更新本文。
