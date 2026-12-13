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
| T1 | 分组表放在代码里；读配置和环境变量；按组注册工具；INSTRUCTIONS 和提示词按组拼接；加 `contribbot_tools`；巡检程序启动时设置 `CONTRIBBOT_TOOL_GROUPS=patrol` | 默认 `tools/list` 为 43 个（合并前 42 个加自检工具）；`full` 为 82 个（81 加自检工具）；未知组名启动失败；巡检测试全绿 | 不改工具名，技能暂时不动。**已实现**（2026-12-10，见 §12） |
| T2 | 改技能：github 步骤改用宿主能力，knowledge 步骤改为可选，加 `tool-groups` 元数据 | 默认方案下逐个走一遍 12 个技能，不调用未开启的工具 | 走查可以和两周真实使用合并。**已改，静态核对通过；宿主走查未做**（2026-12-10，见 §13） |
| T3 | 合并工具（§5），技能同步改名，删除 `consult_start` | 默认 `tools/list` 为 34 个；所有被合并工具的测试迁移后全绿 | D3 已定。**已实现**（2026-12-10，见 §14） |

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

## 12. T1 实施记录（2026-12-10）

### 12.1 改了什么

| 改动 | 文件 | 备注 |
| --- | --- | --- |
| 分组表、方案、读配置 | `packages/mcp/src/mcp/tool-groups.ts` | 10 组共 81 个工具，和 §3 一致；方案 `main`、`full`、`patrol` 和 §4 一致。设置文件是数据目录下的 `settings.yaml`（默认 `~/.contribbot/settings.yaml`） |
| 环境变量和设置文件的关系 | 同上 | `CONTRIBBOT_TOOL_GROUPS` 第一项是方案名时，整个替换设置文件；只有 `+组`、`-组` 时，在设置文件的结果上再增减。§4 只说「优先级高于配置文件」，这是实施时补的细节 |
| 按组注册 | `packages/mcp/src/mcp/server.ts` | 所有工具经过同一个门：组关着就跳过；工具不在分组表里，启动直接失败，新工具没法绕过分层 |
| 服务说明按组拼接 | `packages/mcp/src/mcp/instructions.ts` | 原文逐段搬过来，拆成段落。某段提到关着的组里的工具，整段不出现，不靠人工标注。原来混在一起的三处拆开了：「任务管理」里的 `todo_claim`、「GitHub 写入」里的联动写入、managed 收尾里的 `issue_close`。github 组关着时，多一条「用宿主自己的 GitHub 能力（例如 gh）」 |
| 提示词按组注册 | 同 `server.ts` | `daily-sync` 要 project、upstream、delivery；`start-task` 要 project、todo、delivery；`pre-submit` 要 delivery；`weekly-review` 要 project、todo、upstream。只用到 github 组的步骤不算硬性要求：组关着时改成「用宿主的 GitHub 能力」，所以默认方案下四个提示词都在 |
| 自检工具 | `contribbot_tools` | 始终注册；列出方案、来源、每组开关和工具名，以及设置文件和环境变量两种开启方法 |
| 巡检用自己的方案 | `packages/agent/src/contribbot_agent/mcp_client.py` | 启动 MCP 时固定 `CONTRIBBOT_TOOL_GROUPS=patrol`，不受用户默认方案影响。巡检代码调用的 20 个工具全部在 `patrol` 方案里（静态核对） |
| 现有测试 | 7 个调用 `createServer()` 的测试文件 | 改为显式传 `full`，测的仍是全部工具，也不会读到真实的设置文件 |

### 12.2 验证

在源码副本里运行（Linux arm64、Node 24.23.0、pnpm 10.34.9）：

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| `typecheck` | 通过 | 五个 TS 包 |
| `tool-groups.test.ts` | 48 通过 | 分组表覆盖全部工具；三个方案的数量；每个组单独关、每个默认关的组单独开，共 18 种组合，`tools/list` 都和分组表一致，服务说明和提示词都不提关着的工具；默认方案保留主链路规则；自检工具输出；环境变量、设置文件、未知名称、格式错误 |
| 真实启动源码 MCP | 默认 43、`full` 82、`patrol` 56、`main,+github` 59；设置文件开 knowledge 为 49 | 临时 HOME，stdio。未知组名或方案名时进程退出，错误里有名字 |
| Python 测试 | 123 通过 | 新增 1 项：巡检启动 MCP 时用 `patrol` 方案，即使外面设了别的值 |
| mcp `test` | 1470 通过、1 失败、3 跳过 | 唯一的失败是包边界文档里的 F3（`SyncReportStore.list` 旧链接），T1 之前就有。`consult.test.ts` 通过真实 stdio 启动服务，Consult 默认关以后它找不到工具，改为在测试环境里设 `main,+consult` |
| 其余包、`test:boundaries`、`test:dev-setup` | 全过 | core 23、platform、agent-runtime、runner、web；边界 14；安装 53 |
| `test:dev-exec-smoke`、`test:execution-smoke` | 通过 | 都用默认方案启动真实服务，用到的工具都在 `main` 里 |
| `test:data-reset` | 11 通过、1 失败 | F4，T1 之前就有；根目录 `pnpm test` 因此在这一步停下，其余各包是单独跑的 |

没有在宿主里实际走一遍技能：技能还会提到默认关掉的 github 组工具，这是 T2 的范围（§9）。

## 13. T2 实施记录（2026-12-10）

| 改动 | 文件 | 备注 |
| --- | --- | --- |
| 元数据 | 12 个 `skills/*/SKILL.md` 的 frontmatter | `metadata.tool-groups`：必须开启的组；`metadata.optional-tool-groups`：可选的组。Agent Skills 的 metadata 是字符串映射，所以用空格分隔的字符串，不用列表 |
| 标题下的工具组说明 | 同上 | 一句话写明需要哪些组、可选组未开启时怎么办，以及缺工具时用 `contribbot_tools` 查看 |
| github 组步骤给出 `gh` 做法 | daily-sync、dashboard、fork-triage、issue、pr、pre-submit、start-task、weekly-review | 每个用到 github 组工具的地方写了对应的 `gh` 命令。评论、更新 PR、回复 review 是公开写入，两种做法都要先给用户看内容并得到确认；安全告警查不到时报告「未检查」，不当作 0 |
| knowledge 步骤改为可选 | start-task 第 7 步、weekly-review 第 4 步 | 组未开启时跳过，并告诉用户 |
| consult | consult 技能必须开 consult 组；todo 技能里的顾问咨询是可选 | 未开启时告诉用户开启方法，不绕过 |
| 静态核对测试 | `packages/mcp/src/mcp/skill-tool-groups.test.ts` | 37 项：声明的组和技能里实际提到的工具一一对应；除 consult 外只依赖默认开启的组；每个可选组都有替代说明，github 组必须给出 `gh` 做法。往一个技能里加一个没声明的工具时测试失败（已试） |

各技能的组：

| 技能 | 必须 | 可选 | 备注 |
| --- | --- | --- | --- |
| consult | execution、consult | — | consult 默认关，技能开头先查 |
| daily-sync | project、upstream、delivery | github | none 模式的概况改用 `gh` |
| dashboard | project、todo、upstream | github | — |
| fork-triage | project、upstream、delivery | github | 看提交和比较分支改用 `gh api` |
| init | project | — | — |
| issue | delivery | github | 创建、关闭在 delivery 组；浏览、详情、评论改用 `gh` |
| pr | todo、delivery | github | 创建在 delivery 组；其余改用 `gh` |
| pre-submit | todo、delivery | github | — |
| project-onboard | project、upstream、delivery | — | — |
| start-task | project、todo、execution、delivery | github、knowledge | — |
| todo | todo、execution、delivery | consult | — |
| weekly-review | project、todo、upstream | github、knowledge | — |

没做的：§9 的完成标准是在默认方案下逐个走一遍 12 个技能。静态测试只证明技能没有引用未声明的工具，不证明宿主照着做时一定不去调关掉的工具；走查和两周真实使用一起做。`gh` 命令是按 `gh` 的公开用法写的，没有逐条实际运行。

## 14. T3 实施记录（2026-12-10）

| 合并后 | 取代 | 参数检查 | 备注 |
| --- | --- | --- | --- |
| `project_lifecycle(action)` | `project_status`、`project_archive`、`project_restore` | `action` 必填 | status 仍返回 JSON 文本，巡检预检照旧可用 |
| `todo_maintain(action)` | `todo_restore`、`todo_reopen`、`todo_delete`、`todo_compact` | 每个动作只收自己的参数：restore/reopen/delete 必须有 `item`；compact 不收 `item`；`force` 只给 delete、compact；`before`、`keep` 只给 compact。多传就报错，不会忽略 | delete、compact 的 `force` 确认门禁不变 |
| `todo_context(mode)` | `todo_context`、`todo_resume`、`todo_check` | `mode` 可省略，默认 context | 本来就是同一个函数；resume 才修复派生文档 |
| `upstream_list(version?)` | `upstream_list`、`upstream_detail` | 带 `version` 时必须带 `upstream_repo` | — |
| `upstream_sync_check(history)` | `upstream_sync_check`、`sync_history` | `history=true` 时不收其他参数；否则 `upstream_repo` 必填 | `upstream_repo` 在 schema 里改为可选，原来的必填改由处理函数检查 |
| 删除 `consult_start` | — | — | 连同 `consultStart`、它的 schema、导出和两项测试一起删除 |

旧名还出现在工具输出、技能、巡检和测试里，一并改了：
- 工具输出：project-init、project-lifecycle、todo-detail、todo-compact、record-files、execution/local 里提示「用 xxx」的文字。
- 技能：daily-sync、dashboard、init、start-task、todo（含 `references/execution.md`）、weekly-review、consult。
- Python 巡检：预检改调 `project_lifecycle(action=status)`。
- 测试与 execution smoke。

`tool-groups.ts` 里留了 `MERGED_TOOLS` 对照表（旧名 → 新用法）。测试用它核对：服务说明、提示词、技能（含 references）里不再出现任何旧名。

### 14.1 验证

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| `typecheck` | 通过 | — |
| mcp `test` | 1521 通过、1 失败、3 跳过 | 失败的仍是 F3 |
| 合并工具测试 | 通过 | 旧名不再注册；各动作的参数检查；`upstream_list`、`upstream_sync_check` 的必填与互斥 |
| 真实启动源码 MCP | 默认 34、`full` 72、`patrol` 49 | 和 §5 的目标一致 |
| Python 测试 | 123 通过 | 巡检预检改名 |
| 其余包、边界、安装测试、两个 execution smoke | 全过 | — |

## 15. 分期状态（2026-12-10）

| 期 | 状态 | 备注 |
| --- | --- | --- |
| T1 | 已实现，测试通过 | §12 |
| T2 | 已改，静态核对通过 | 宿主内走查和两周真实使用一起做 |
| T3 | 已实现，测试通过 | §14。做完标准退出条件 3（默认 ≤ 约 35）在源码上满足：34 个 |

以上都没有提交（用户没有要求）。
