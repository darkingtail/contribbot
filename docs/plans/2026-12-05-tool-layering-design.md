# MCP 工具分层设计

日期：2026-12-05，Asia/Shanghai。
状态：**设计已定**，§8 的 D1–D5 用户 2026-12-06 按建议确认。本文不授权开发、不改数据；开发按 §9 分期另行开始。
上位文档：[1.0 做完标准](2026-12-04-v1-definition-of-done.md) §6 退出条件 3（原为默认工具集约 30 个以内，按 D5 已改为约 35 以内）与架构项「工具分层」。

## 0. 名词解释

| 名词 | 意思 | 备注 |
| --- | --- | --- |
| 工具 | contribbot-mcp 注册给 Agent 调用的一个功能，例如 `todo_list` | Agent 每次对话都会看到全部已注册工具的名称和说明 |
| 工具组 | 按使用场景划分的一组工具，例如「上游追踪」 | 整组开或关 |
| 方案（profile） | 一组工具组的组合，例如「主链路」 | 用户在配置里选一个方案，再增减个别组 |
| 合并 | 把几个只是动作不同的工具合成一个带 `action` 参数的工具 | 能力不变，数量变少 |

## 1. 为什么要分层

| 问题 | 影响 | 备注 |
| --- | --- | --- |
| 81 个工具一次全部注册 | Agent 每轮都要读全部名称和说明，选错工具的概率变高，也占用上下文 | 有的宿主会按需加载工具（例如 Claude Code），影响小一些；其他宿主不一定，未逐一核实 |
| 冻结或实验性的模块也默认暴露 | 例如 Bounty 7 个、Knowledge 演进 6 个、Consult 8 个，主链路用不到 | Bounty 已决定默认隐藏 |
| 服务说明（INSTRUCTIONS）写死了所有工具 | 关掉某组后，说明里还会提到不存在的工具 | 说明也要按组生成 |

目标：

1. 默认只开主链路（发现 → Todo → PR → 对齐记录）需要的工具，数量约 30 个。
2. 其余工具按组手动开启，**不删除能力**。
3. 机器客户端（Python 巡检）按自己的需要开组，不受默认方案影响。
4. 关掉的组不出现在工具列表、服务说明和提示词里。

## 2. 现状（2026-12-05 源码核对）

- 注册的工具共 **81 个**：76 个直接注册，另有 5 个在循环里注册（`todo_context`、`todo_resume`、`todo_check`、`todo_plan`、`todo_operation`）。做完标准里写的 78 个是旧数字，已同步更正。
- 没有任何开关，全部无条件注册（`packages/mcp/src/mcp/server.ts`）。
- 已有按环境变量控制行为的先例：`CONTRIBBOT_QUIET`。
- Python 巡检程序自己启动 contribbot-mcp 作为客户端（`packages/agent/src/contribbot_agent/mcp_client.py`），调用约 20 个工具，详见 §3 的「巡检」列。
- 12 个技能各自调用的工具已逐个统计。**没有任何技能用到**的有 17 个：Bounty 全部 7 个，以及 `discussion_list`、`discussion_detail`、`knowledge_rollback_update`、`patrol_record`、`patrol_run_get`、`sync_history`、`todo_check`、`todo_operation`、`upstream_detail`、`upstream_update`。其中 `patrol_*` 只给巡检程序用；`todo_check`、`todo_operation` 只在服务说明里出现。

## 3. 分组

每个工具只属于一个组。「技能」列写的是用到它的技能，「巡检」列标出 Python 巡检程序是否调用。

| 组 | 工具 | 数量 | 默认 | 备注 |
| --- | --- | --- | --- | --- |
| `project` 项目与上下文 | `project_init`、`project_list`、`project_status`、`project_archive`、`project_restore`、`repo_config`、`parent_refresh`、`repo_info`、`project_guidance` | 9 | 开 | `repo_info` 是纯 GitHub 查询，但 init 确认追踪源时必须用，所以放在这里 |
| `todo` Todo 生命周期 | `todo_list`、`todo_add`、`todo_activate`、`todo_detail`、`todo_update`、`todo_progress`、`todo_done`、`todo_cancel`、`todo_archive`、`todo_restore`、`todo_reopen`、`todo_delete`、`todo_compact` | 13 | 开 | — |
| `execution` 受管执行 | `todo_context`、`todo_resume`、`todo_check`、`todo_plan`、`todo_operation`、`todo_control` | 6 | 开 | 做完标准里属于「必须」 |
| `upstream` 上游追踪 | `upstream_daily`、`upstream_daily_act`、`upstream_daily_skip_noise`、`upstream_sync_check`、`upstream_list`、`upstream_detail`、`upstream_update`、`upstream_compact`、`sync_history` | 9 | 开 | 核心差异化能力 |
| `delivery` 联动写入 | `todo_claim`、`issue_create`、`issue_close`、`pr_create`、`sync_fork` | 5 | 开 | 写 GitHub 的同时更新本地记录，宿主自己的 GitHub 能力做不到 |
| `github` 纯 GitHub 封装 | `project_dashboard`、`issue_list`、`issue_detail`、`pr_list`、`pr_summary`、`pr_update`、`pr_review_comments`、`pr_review_reply`、`comment_create`、`actions_status`、`security_overview`、`commit_detail`、`compare_refs`、`discussion_list`、`discussion_detail`、`contribution_stats` | 16 | **关**（见 D2） | 不读写 contribbot 数据；宿主可以用 `gh` 命令或 GitHub 官方 MCP 替代。巡检要用其中 7 个 |
| `knowledge` 知识 | `knowledge_write`、`knowledge_propose_update`、`knowledge_proposals`、`knowledge_apply_update`、`knowledge_reject_update`、`knowledge_rollback_update` | 6 | 关 | 模块冻结；资源 `knowledge://` 仍保留只读 |
| `consult` 顾问 | `consult_start`、`consult_prepare`、`consult_request`、`consult_status`、`consult_read`、`consult_control`、`consult_decide`、`consult_purge_raw` | 8 | 关（见 D4） | `consult_start` 已是空壳（只提示新流程），建议删除 |
| `patrol` 巡检记录 | `patrol_record`、`patrol_run_get` | 2 | 关 | 只给巡检程序用 |
| `bounty` 赏金 | `bounty_create`、`bounty_list`、`bounty_detail`、`bounty_claim`、`bounty_link_pr`、`bounty_mark_ready`、`bounty_settle` | 7 | 关 | 用户 2026-12-04 已决定默认隐藏 |

合计 81 个。只按组开关、不合并的话，默认开启 `project`、`todo`、`execution`、`upstream`、`delivery`，共 **42 个**，超过目标。所以还需要 §5 的合并。

## 4. 开关机制

| 方面 | 设计 | 备注 |
| --- | --- | --- |
| 配置文件 | `~/.contribbot/settings.yaml` 里的 `tools.profile`（方案名）、`tools.enable`、`tools.disable`（组名列表） | 全局设置，不按项目区分 |
| 环境变量 | `CONTRIBBOT_TOOL_GROUPS`，例如 `main,+consult,-upstream`：先选方案，再用 `+`、`-` 增减 | 优先级高于配置文件；巡检程序用它给自己开组 |
| 内置方案 | `main`（默认：project、todo、execution、upstream、delivery）、`full`（全部，含 bounty）、`patrol`（巡检所需） | `patrol` = project、todo、upstream、github、knowledge、patrol |
| 生效时机 | MCP 服务启动时读取一次。改了要重启宿主或重连 MCP | 简单可靠；运行中切换见 §6 |
| 写错了怎么办 | 未知的组名或方案名**启动失败并报出名称**，不静默忽略 | 避免以为开了其实没开 |
| 服务说明与提示词 | INSTRUCTIONS 拆成按组的段落，只拼接已开启的组；提示词（`daily-sync` 等）声明所需的组，缺组时不注册 | — |
| 资源 | `knowledge://` 只读资源始终保留 | 不算工具，不占数量 |
| 自检 | 新增一个始终开启的只读工具 `contribbot_tools`：列出当前方案、已开和未开的组，以及开启方法 | 技能发现缺工具时，可以据此提示用户。它计入工具数量 |

## 5. 合并（第二期）

合并只针对「同一个对象、动作不同、参数相近」的工具。**有用户门禁差异的工具不合并**，例如 `todo_plan`（需要用户确认计划摘要）不和 `todo_operation` 合并，`todo_archive`（预览加确认的两步流程）保持独立。

| 合并后 | 合并前 | 减少 | 备注 |
| --- | --- | --- | --- |
| `project_lifecycle(action: status\|archive\|restore)` | `project_status`、`project_archive`、`project_restore` | 2 | — |
| `todo_maintain(action: restore\|reopen\|delete\|compact)` | `todo_restore`、`todo_reopen`、`todo_delete`、`todo_compact` | 3 | 低频维护操作；`delete` 的 `force` 确认保留 |
| `todo_context(mode: context\|resume\|check)` | `todo_context`、`todo_resume`、`todo_check` | 2 | 现在本来就是同一个函数在循环里注册 |
| `upstream_list(version?)` | `upstream_list`、`upstream_detail` | 1 | 不带版本是总览，带版本是详情 |
| `upstream_sync_check(history: true)` | `upstream_sync_check`、`sync_history` | 1 | — |
| 删除 `consult_start` | 空壳工具 | 1 | 在 consult 组，不影响默认数量 |

合并后默认方案 `main` 为：project 7 + todo 10 + execution 4 + upstream 7 + delivery 5 + `contribbot_tools` 1 = **34 个**。比做完标准的「约 30」多 4 个。可选的继续压缩办法：

| 办法 | 默认数量 | 代价 | 备注 |
| --- | --- | --- | --- |
| A. 接受 34，把做完标准改为「约 35 以内」 | 34 | 无 | **建议**。剩下的都是主链路实际要用的 |
| B. 把 `todo_maintain`、`upstream_compact`、`upstream_update`、`parent_refresh` 移到新的 `maintenance` 组（默认关） | 30 | 周报等低频技能要先开组，开组又要重启 | 换来的数量收益小，日常多一步操作 |

## 6. 以后：运行中切换

MCP 协议允许服务端在运行中通知「工具列表变了」（`tools/list_changed`）。以后可以让 `contribbot_tools` 直接开关组，不必重启。
但各宿主对这个通知的支持程度不一，没有核实。所以 1.0 不依赖它，等 macOS 真机试用时顺便测一下 Claude Code、Codex 的表现，再决定。

## 7. 技能要跟着改什么

| 改动 | 涉及技能 | 备注 |
| --- | --- | --- |
| 用到 `github` 组工具的步骤，改为「用宿主的 GitHub 能力（例如 `gh`）；如果开了 contribbot 的 github 组，也可以用它」 | daily-sync、dashboard、fork-triage、issue、pr、pre-submit、start-task、weekly-review | 有 `project_dashboard`、`pr_summary`、`pr_review_comments`、`actions_status` 等。`gh` 是用户的工具，不绑定任何 Agent |
| 用到 `knowledge` 组的步骤改为可选：组未开就跳过并说明 | start-task、weekly-review | Knowledge 冻结 |
| `consult` 技能开头检查组是否开启，没开就提示开启方法 | consult、todo（`consult_prepare`） | — |
| 合并后的工具名全部替换 | 所有用到被合并工具的技能 | 第二期一起改 |
| 技能只依赖 MCP 工具，不用宿主专属功能 | 全部 | 做完标准 §3「主 Agent 侧可移植」已定的约束 |

技能的 frontmatter 增加 `metadata.tool-groups`，写明依赖哪些组。这是 Agent Skills 允许的自定义元数据，不影响可移植性。

## 8. 决策（用户 2026-12-06 全部按建议确认）

| # | 问题 | 背景 | 结论 | 备注 |
| --- | --- | --- | --- | --- |
| D1 | 怎么开关 | 运行中切换要依赖宿主支持，没核实；启动时读配置最简单可靠，但改了要重启 | **启动时读配置文件加环境变量**；运行中切换等真机核实后再说 | §4、§6 |
| D2 | 纯 GitHub 封装（16 个）默认关吗 | 它们不碰 contribbot 数据，宿主一般都能用 `gh`；但其中几个有 contribbot 特有的整理（例如 `pr_summary` 按组件分组改动文件），关掉后这些整理就没了 | **默认关**，技能改用宿主的 GitHub 能力；你习惯用的话，在自己的配置里加 `+github` 即可 | 这是对默认数量影响最大的一项 |
| D3 | 要不要合并工具 | 合并会改工具名，技能要跟着改；目前只有你一个用户，也没发布，改名没有外部影响 | **合并**，放在第二期，§5 的 5 组 | 有门禁差异的工具不合并 |
| D4 | Consult 默认开吗 | Consult 在 1.0 是「必须解绑」，但功能冻结；用它还要先装好 Provider 层和 `contribbot-run` | **默认关**，要用时在配置里开 | 只影响默认值，你自己的配置可以一直开着 |
| D5 | 默认数量目标 | 合并后是 34 个，比「约 30」多 4 个；再压就要把低频维护工具挪出去，日常多一步 | **接受 34**，做完标准退出条件 3 改为「约 35 以内」 | §5 的办法 A |

## 9. 分期

| 期 | 内容 | 完成标准 | 备注 |
| --- | --- | --- | --- |
| T1 | 分组表放在代码里；读配置和环境变量；按组注册工具；INSTRUCTIONS 和提示词按组拼接；加 `contribbot_tools`；巡检程序启动时设置 `CONTRIBBOT_TOOL_GROUPS=patrol` | 默认 `tools/list` 为 43 个（合并前 42 个加自检工具）；`full` 为 82 个（81 加自检工具）；未知组名启动失败；巡检测试全绿 | 不改工具名，技能暂时不动 |
| T2 | 改技能：github 步骤改用宿主能力，knowledge 步骤改为可选，加 `tool-groups` 元数据 | 默认方案下逐个走一遍 12 个技能，不调用未开启的工具 | 走查可以和两周真实使用合并 |
| T3 | 合并工具（§5），技能同步改名，删除 `consult_start` | 默认 `tools/list` 为 34 个；所有被合并工具的测试迁移后全绿 | D3 已定 |

## 10. 测试要点

- 每个方案和增减组合下，`tools/list` 的数量和名单与分组表一致。
- 关掉的组：工具不出现，INSTRUCTIONS 不提到它们，相关提示词不注册。
- 分组表覆盖全部已注册工具，不多不少：新增工具忘了归组时，测试失败。
- 未知组名、未知方案名：启动失败，错误信息里有名称。
- 巡检程序用 `patrol` 方案能跑完一次巡检。
- 合并后：旧工具的每个行为都能用新工具加对应 `action` 完成，原有门禁（版本号、`force`、预览确认）不变。

## 11. 依据与限制

- 依据：`packages/mcp/src/mcp/server.ts`（工具注册、INSTRUCTIONS、提示词）、`packages/mcp/src/mcp/server.test.ts`、`skills/*/SKILL.md`（逐个统计工具引用）、`packages/agent/src/contribbot_agent/{patrol,mcp_client,orchestrator,models}.py` 的静态阅读。
- 技能用到哪些工具，是用名称匹配统计的；技能里如果用间接方式提到工具，可能漏算。
- 没有运行任何测试，也没有写代码。
- 各宿主对工具数量的限制、按需加载、`tools/list_changed` 的支持情况都没有核实。
