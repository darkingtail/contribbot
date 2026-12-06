# 本地应用 API 设计（草案）

日期：2026-12-05，Asia/Shanghai。
状态：**设计草案，§9 的 D1–D4 已按建议确认**（用户 2026-12-05）。2026-12-06 在 §4.4 加了「在等别人」一栏（借鉴 Orca Bots，见做完标准 §7.6）。本文不授权开发、不改数据。
上位文档：[1.0 做完标准](2026-12-04-v1-definition-of-done.md) §4、§6（退出条件 7、架构项「本地应用 API」「包边界」）、§7.5（路线乙）。

## 0. 名词解释

| 名词 | 意思 | 备注 |
| --- | --- | --- |
| 本地应用 API | 在本机运行的一个 HTTP 服务，给界面读写 contribbot 数据 | 只监听 `127.0.0.1`，不对外 |
| 界面 | 自建 Web 前端、Orca 插件面板、以后的桌面壳 | 三者用同一套前端代码（路线乙） |
| 应用服务 | 一层返回**结构化数据**的函数，例如「列出某项目的 Todo」 | 本地 API 和 MCP 工具都调它；规则只写一份 |
| 存储（store） | 读写 YAML 文件的类，例如 `TodoStore`、`UpstreamStore` | 现在大多在 `packages/mcp` 里 |
| 门禁 | 写操作前必须通过的检查，例如版本号匹配、预览后确认 | MCP 工具里已有，API 不能绕过 |

## 1. 目标与非目标

目标：

1. 所有界面**只通过这一个接口**读写数据，不直接读 YAML（做完标准退出条件 7）。
2. 1.0 的数据视图要用到的数据都能拿到：项目和仓库关系、Todo 及执行进度、上游变更、巡检结果、待你决定的事项。
3. 写操作和 MCP 走**同一套应用服务和门禁**，Agent 和界面同时写也不会互相覆盖。
4. 界面能及时知道数据变了（Agent 通过 MCP 改了 Todo，界面自动刷新）。

非目标（1.0 不做）：

| 不做 | 原因 | 备注 |
| --- | --- | --- |
| 从界面触发 GitHub 上的操作（建 issue、提 PR、领取、评论） | 这些操作对外可见、不可撤回，现在由 Agent 经 MCP 在你确认后执行 | 界面只显示状态；以后要做再单独设计 |
| 从界面启动 Agent（Consult、Patrol、Remediate） | 依赖 Provider 层先落地 | Provider 层 P2 之后再评估 |
| 远程访问、多用户 | 只有你一个人用，只在本机 | — |
| 终端、会话、worktree、diff | 交给 Orca（路线乙） | — |

## 2. 现状（2026-12-05 源码核对）

| 事实 | 位置 | 对本设计的影响 | 备注 |
| --- | --- | --- | --- |
| 旧 Web UI 只有一个接口 `GET /api/projects`，直接调 core 的 `scanStoredProjects`、`readTodoItems` 并自己读巡检文件 | `packages/web/server.mjs` | 可以作为只读部分的起点；巡检读取要挪进共享代码 | 已有「读不了就报诊断，不编造 0」的做法，保留 |
| core 只有 Todo 的读取、仓库身份与配置、项目扫描、Todo 锁、Consult、执行契约 | `packages/core/src` | 只读的项目和 Todo 视图已经能只靠 core | — |
| `TodoStore`、`UpstreamStore`、`KnowledgeProposalStore`、`PatrolStore`、`BountyStore` 等存储都在 mcp 包里 | `packages/mcp/src/core/storage` | API 要读上游、知识、巡检，或者要写任何东西，现在都只能依赖 mcp 包 | 这就是做完标准里的「包边界」问题 |
| MCP 工具函数直接返回 **Markdown 字符串**，例如 `todoList(): Promise<string>` | `packages/mcp/src/core/tools/core/*.ts` | API 不能复用这些函数，需要先拆出返回结构化数据的应用服务 | — |
| Todo 写入有跨进程锁（`withTodoLock`），通过 `TodoStore.transaction` 使用 | `core/src/todo/lock.ts`、`mcp/.../todo-store.ts` | API 和 MCP 是两个进程，只要都走这个事务，同时写 Todo 是安全的 | — |
| `upstream.yaml`、`knowledge.proposals.yaml` 的写入是原子替换文件，但**没有跨进程锁** | `upstream-store.ts`、`knowledge-proposal-store.ts` | 两个进程同时写可能丢更新。API 开放这两类写操作前要先补锁 | 静态阅读得出，未实测 |

## 3. 总体结构

```
Web 前端 ─┐
Orca 面板 ─┼─HTTP(127.0.0.1)─▶ app-server（本地应用 API）─┐
桌面壳 ────┘                                              ├─▶ 应用服务（结构化）─▶ 存储 ─▶ ~/.contribbot/
Agent ──────MCP(stdio)──────▶ contribbot-mcp（工具 = 应用服务 + Markdown 格式化）┘
```

| 层 | 职责 | 放在哪 | 备注 |
| --- | --- | --- | --- |
| 存储 | 读写 YAML、校验结构、加锁 | **core**（从 mcp 迁入，见 D2） | 只做本地文件，不碰网络 |
| 应用服务 | 组合存储，返回结构化结果；写操作在这里执行门禁 | **core** | MCP 和 API 共用；不含 GitHub 调用 |
| MCP 工具 | 调应用服务，把结果格式化成 Markdown；需要 GitHub 的工具继续在 mcp 里 | mcp | 对 Agent 的行为不变 |
| app-server | HTTP 路由、鉴权、序列化、变更推送；顺便托管前端静态文件 | 新包 `packages/app-server` | 不写业务规则 |
| 前端 | 渲染视图 | 以后的新包（技术选型另定） | 只依赖 API 和 core 导出的类型 |

原则：**业务规则只在应用服务里写一次**。app-server 和 MCP 都是薄壳，谁也不直接读写 YAML。

## 4. 接口

### 4.1 约定

| 约定 | 内容 | 备注 |
| --- | --- | --- |
| 前缀 | `/api/v1/` | 以后不兼容的改动换 v2 |
| 项目标识 | 仓库身份的 digest（和现在的数据目录、旧 Web UI 一致） | 完整身份 `{platform, instance, path}` 放在返回数据里 |
| 返回格式 | `{ data, problems, generated_at }` | `problems` 是诊断列表：某个文件读不了时报告原因，**不编造 0 或空列表** |
| 并发写 | 写请求带上读取时拿到的版本号（例如 Todo 的 `lifecycle_revision`），不匹配返回 `409` | 和 MCP 现有门禁一致 |
| 错误 | HTTP 状态码 + `{ error: { code, message } }` | `code` 是稳定的英文标识，界面可据此提示 |
| 类型 | 请求和响应的结构用 zod 定义在 core 里，app-server 校验、前端复用 TS 类型 | 不另外维护一份 OpenAPI |

### 4.2 读取（第一期）

| 接口 | 返回 | 来源 | 备注 |
| --- | --- | --- | --- |
| `GET /api/v1/health` | 版本、数据目录、schema 版本 | — | 界面启动时检查 |
| `GET /api/v1/projects?status=active\|archived\|all` | 项目列表：身份、parent、tracking、生命周期、Todo 计数、最近巡检状态 | core（已有） | 旧 `/api/projects` 的替代 |
| `GET /api/v1/projects/{digest}` | 单个项目：配置、项目模式、诊断 | core（已有） | — |
| `GET /api/v1/projects/{digest}/todos?status=` | Todo 列表（六态），含当前执行摘要 | core（已有读取） | — |
| `GET /api/v1/projects/{digest}/todos/{todo_id}` | Todo 详情：执行记录、进度与 Next、关联 PR、实现记录正文、`lifecycle_revision` | core + 迁入的部分 | PR review 的刷新要调 GitHub，**不做**；只显示上次缓存的结果 |
| `GET /api/v1/projects/{digest}/upstream` | 跟踪源、版本同步状态、待处理的每日 commits | `UpstreamStore`（迁入 core） | — |
| `GET /api/v1/projects/{digest}/patrol/latest` | 最近一次巡检的状态和报告 | `PatrolStore`（迁入 core） | 旧 Web UI 的读取逻辑挪过来 |
| `GET /api/v1/projects/{digest}/knowledge` | 知识条目列表、待审提案 | 知识存储（迁入 core） | Knowledge 功能冻结，只读展示 |
| `GET /api/v1/attention` | **跨项目的待决项**，分「要你处理」和「在等别人」两栏，见 §4.4 | 各应用服务汇总 | 「今天要我处理什么」只看第一栏 |
| `GET /api/v1/events` | 变更推送，见 §6 | — | Server-Sent Events |

### 4.3 写操作（第二期，只做本地操作）

| 接口 | 作用 | 门禁 | 备注 |
| --- | --- | --- | --- |
| `POST .../todos` | 新建 Todo（不带 issue 引用） | 和 `todo_add` 一致 | 带 issue 引用的要拉 GitHub 标签，留给 MCP |
| `POST .../todos/{id}/status` | 改为 idea / backlog / active | `expected_lifecycle_revision` | 和 `todo_update` 相同的状态限制 |
| `POST .../todos/{id}/notes` | 追加笔记 | 同上 | — |
| `POST .../todos/{id}/cancel` | 取消未开工或非受管的 Todo | 版本号 + `decision` 文本 | 和 `todo_cancel` 一致；受管执行的取消仍走 `todo_control` |
| `POST .../todos/archive/preview` → `POST .../todos/archive` | 归档：先预览，再按精确 ID 和快照确认 | 预览返回的快照必须原样带回 | 和 `todo_archive` 的两步确认一致 |
| `POST .../upstream/daily/{sha}/skip` | 跳过某条上游 commit | 版本号 | 只做 skip；标记为 issue 或 PR 会产生 GitHub 操作，留给 MCP |
| `POST .../knowledge/proposals/{id}/apply`、`/reject` | 审阅知识提案 | 提案状态必须是 pending | Knowledge 冻结，但审阅是已有能力 |

所有写操作都**不触发网络请求**。需要对外的动作（领取、建 issue、提 PR、评论、同步 fork）在界面上只显示「在 Agent 中执行」的提示。

### 4.4 待决项（`/api/v1/attention`）

返回两栏：`needs_you`（要你处理）和 `waiting`（在等别人）。
分两栏借鉴自 Orca Bots 的 `needs_you` / `waiting`（做完标准 §7.6）：
等别人的事混在「要你处理」里会淹没真正要你做的事；完全不显示，你又会忘了它还挂着。

每一项都带上来源项目、类型、发生时间、跳转目标。

**要你处理**（`needs_you`）：

| 类型 | 判断依据 | 备注 |
| --- | --- | --- |
| `tracking_pending` | 仓库配置的 tracking 状态是 pending，等你确认跟踪哪个上游 | core 已有字段 |
| `execution_needs_help` | 受管执行发出了 request_help，或检查结果是 blocked | 具体字段在实现时对照执行契约确定 |
| `execution_control_pending` | 有暂停或取消请求还没收尾 | — |
| `knowledge_proposal_pending` | 有待审知识提案 | `countPendingProposals` 已有 |
| `patrol_failed` | 最近一次巡检失败或报告缺失 | — |
| `data_problem` | 某个项目的数据文件读不了 | 来自 `problems` |

**在等别人**（`waiting`）：每一项多两个字段，`waiting_on`（在等谁）和 `reason`（在等什么，一句话）。

| 类型 | 判断依据 | `waiting_on` | 备注 |
| --- | --- | --- | --- |
| `upstream_pr_submitted` | 上游跟踪条目的状态是 `pr_submitted` | 上游维护者 | 字段已有（`UpstreamItemStatus`） |
| `delivery_awaiting_merge` | 交付终点是 merged，但目前只到 submitted | 审阅者 | 具体字段在实现时对照执行契约确定 |
| `execution_running` | 受管执行的宿主任务状态是 running | 执行 Agent | 同上；状态是 unknown 时归「要你处理」的 `execution_needs_help` |

只用本地数据判断（[包边界设计](2026-12-06-package-boundary-design.md) D1：core 不联网）。
PR 的审阅结果只由 `todo_detail` 刷新时以 Markdown 写进 Todo 实现记录，没有结构化字段；CI 状态完全没有存到本地。
这两类**第一期不显示**。以后如果 MCP 把查到的结果按结构存到本地，再加类型，并在界面上标明「截至某时」。
「等太久自动提醒」放到 1.0 之后。

## 5. 安全

本机任何网页都能向 `127.0.0.1` 发请求，所以「只监听本机」不等于安全。

| 风险 | 对策 | 备注 |
| --- | --- | --- |
| 恶意网页从浏览器调 API（跨站请求） | 每次启动生成随机令牌；写入 `~/.contribbot/app/server.json`（权限 0600）；所有 `/api` 请求必须带 `Authorization: Bearer <令牌>` | 浏览器跨站请求带不上这个头 |
| DNS 重绑定（恶意域名解析到 127.0.0.1） | 检查 `Host` 头只能是 `127.0.0.1:<端口>` 或 `localhost:<端口>` | — |
| 跨域读取 | 不返回 `Access-Control-Allow-Origin`；写请求再检查 `Origin`（没有或等于自身） | Orca 面板的来源要在 S6 时确认后加入白名单 |
| 前端怎么拿到令牌 | 启动时打印一次性登录地址 `http://127.0.0.1:<端口>/?code=…`。前端用它换一个 `HttpOnly`、`SameSite=Strict` 的 cookie，此后用 cookie 鉴权 | 桌面壳和 Orca 面板可以直接读 `server.json` |
| 路径穿越 | 项目只按 digest 查找；文件路径全部由服务端推导；沿用 `assertNoSymlinks` | 旧 Web UI 已有做法 |
| 泄露敏感信息 | 不返回令牌、环境变量、凭据；Todo 记录里的内容原样返回（都是你自己的数据） | — |

## 6. 数据变了怎么通知界面

Agent 通过 MCP 改数据时，app-server 并不知道，所以要靠监听文件：

1. app-server 监听 `~/.contribbot/projects/v1/` 下的文件变化，合并 300 毫秒内的连续变化。
2. 通过 `GET /api/v1/events`（Server-Sent Events）推送 `{ type: 'project_changed', digest, files }`。
3. 界面收到后重新拉取对应接口。推送只是提示，数据以重新读取为准。
4. 连接断开时，界面退回到每 30 秒轮询一次。

平台说明：两周真实使用在 macOS 上进行（做完标准退出条件 4），文件监听用系统自带机制即可。以后如果在 Windows 的 WSL 里运行，而数据放在 Windows 磁盘上，文件变化通知不可靠，届时数据目录要放在 WSL 自己的文件系统里，或者只靠轮询。

## 7. 运行方式

| 问题 | 建议 | 备注 |
| --- | --- | --- |
| 怎么启动 | 新命令 `contribbot-app serve`，你手动启动；以后桌面壳负责启动 | 不由 MCP 服务器顺带启动：MCP 进程随 Agent 会话起停，生命周期不合适 |
| 端口 | 默认 4173（和旧 Web UI 相同），可配置；被占用就报错，不自动换 | 实际端口写进 `server.json` |
| 同时跑几个 | 每个数据目录只允许一个实例，用 `server.json` 加进程存活检查 | — |
| 前端从哪来 | app-server 托管前端构建产物，同源访问 | 开发时前端可以单独起 dev server，经代理访问 API |
| 缓存 | 不做跨请求缓存，每次按需读文件；数据量小 | 以后慢了再按文件修改时间加缓存 |

## 8. 分期

| 期 | 内容 | 完成标准 | 备注 |
| --- | --- | --- | --- |
| A1 | 新建 `packages/app-server`；鉴权、Host 检查；health、projects、todos 读取（只用 core 已有能力）；变更推送 | 用 curl 读到真实项目和 Todo；没有令牌返回 401；伪造 Host 返回 403 | 不依赖存储迁移，可以最先做 |
| A2 | 把 `UpstreamStore`、`PatrolStore`、知识存储及相关读取迁入 core；补 upstream、patrol、knowledge、attention 接口 | mcp 的相关测试全绿；API 能读到全部 1.0 视图需要的数据 | 包边界的第一步。存储迁移部分已由[包边界](2026-12-06-package-boundary-design.md) K1 完成（2026-12-06，提交 973d530）；知识条目本身的读取还在 mcp，随第二批迁 |
| A3 | 移除 `packages/web` | 新前端至少覆盖旧 Web UI 的内容 | 依赖新前端 |
| B1 | Todo 写操作：拆出应用服务，MCP 工具改为调用它 + 格式化；API 开放 §4.3 中的 Todo 接口 | API 和 MCP 并发写同一个 Todo 的测试通过（锁 + 版本号） | — |
| B2 | 给 upstream 和知识提案的存储补跨进程锁；开放 skip 和提案审阅 | 并发写测试通过 | 补锁本身对 MCP 也有好处 |

## 9. 决策（2026-12-05 用户按建议确认）

| # | 问题 | 背景 | 结论 | 备注 |
| --- | --- | --- | --- | --- |
| D1 | 界面能不能写数据 | 只读最简单；但只能看不能改，你还得切回 Agent 改 Todo 状态。写操作要复用门禁，工作量更大 | **先只读（A 期），再开放本地写操作（B 期）**；任何对外的 GitHub 操作都不从界面发起 | 做完标准写的是「读取，加上经过现有门禁的写操作」 |
| D2 | 存储放在哪个包 | 存储现在在 mcp 包里。新包如果直接依赖 mcp，最快，但会把 MCP SDK 和 GitHub 客户端一起带进来，方向也反了 | **把本地存储和应用服务迁入 core**，按需分批迁（A2、B1），mcp 只留 MCP 外壳和 GitHub 相关工具 | 同时解决做完标准的「包边界」架构项 |
| D3 | 服务怎么启动 | 可以手动启动，也可以由 MCP 服务器顺带启动 | **手动 `contribbot-app serve`**，以后由桌面壳启动 | MCP 进程随 Agent 会话起停，不适合托管 |
| D4 | 是否需要令牌鉴权 | 只有你一个人用，但浏览器里任何网页都能访问本机端口 | **需要**（§5）。成本很低，能挡住恶意网页 | — |

## 10. 测试要点

- 鉴权：没有令牌、令牌错误、Host 伪造、跨域 Origin 的写请求，都要被拒绝。
- 诊断：Todo 文件损坏、巡检报告缺失、配置无效时，返回 `problems`，不返回编造的空数据；不影响其他项目。
- 并发：API 和 MCP 两个进程同时改同一个 Todo，一个成功，另一个收到 409；文件不损坏。
- 推送：通过 MCP 改 Todo 后，事件流在 1 秒内推出对应项目的变更。
- 待决项分栏：在等别人的项不出现在「要你处理」里；`waiting` 的每一项都有非空的 `waiting_on` 和 `reason`。
- 路径：digest 非法、符号链接，都要拒绝。
- 回归：迁移存储后，mcp 现有测试全部通过，MCP 工具的输出不变。

## 11. 依据与限制

- 依据：`packages/web/server.mjs`、`packages/web/README.md`、`packages/core/src/index.ts`、`core/src/repository/projects.ts`、`core/src/todo/lock.ts`、`core/src/storage/paths.ts`、`packages/mcp/src/index.ts`、`mcp/src/core/storage/*.ts`、`mcp/src/core/tools/core/*.ts` 的静态阅读。
- 没有运行任何测试，也没有写代码。仓库测试需要 pnpm，本机仍未安装。
- §4.4 中执行相关的待决项，具体用哪些字段判断，要在实现时对照 `core/src/execution/contracts.ts` 确定。
- Orca 面板的来源和加载方式要等 S6 实测，§5 的 Origin 白名单届时补充。
