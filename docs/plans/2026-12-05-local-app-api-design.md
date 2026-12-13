# 本地应用 API 设计（草案）

日期：2026-12-05，Asia/Shanghai。
状态：**设计草案，§9 的 D1–D4 已按建议确认**（用户 2026-12-05）。2026-12-06 在 §4.4 加了「在等别人」一栏（借鉴 Orca Bots，见做完标准 §7.6）。本文不授权开发、不改数据。2026-12-10 A1、A2 已实现（见 §12、§13）；2026-12-12 数据视图前端与 A3 已实现（见 §14）；同日 B1（Todo 本地写操作）已实现（见 §15）、B2（上游 skip 与知识提案审阅）已实现（见 §16），均未提交。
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
| A1 | 新建 `packages/app-server`；鉴权、Host 检查；health、projects、todos 读取（只用 core 已有能力）；变更推送 | 用 curl 读到真实项目和 Todo；没有令牌返回 401；伪造 Host 返回 403 | 不依赖存储迁移，可以最先做。**2026-12-10 已实现并验证**，见 §12 |
| A2 | 把 `UpstreamStore`、`PatrolStore`、知识存储及相关读取迁入 core；补 upstream、patrol、knowledge、attention 接口 | mcp 的相关测试全绿；API 能读到全部 1.0 视图需要的数据 | **2026-12-10 已实现并验证**，见 §13。包边界的第一步。存储迁移部分已由[包边界](2026-12-06-package-boundary-design.md) K1 完成（2026-12-06，提交 973d530）；知识条目本身的读取还在 mcp，随第二批迁 |
| A3 | 移除 `packages/web` | 新前端至少覆盖旧 Web UI 的内容 | **2026-12-12 已完成**，数据视图前端同时落地，见 §14 |
| B1 | Todo 写操作：拆出应用服务，MCP 工具改为调用它 + 格式化；API 开放 §4.3 中的 Todo 接口 | API 和 MCP 并发写同一个 Todo 的测试通过（锁 + 版本号） | 2026-12-12 已实现，未提交，见 §15 |
| B2 | 给 upstream 和知识提案的存储补跨进程锁；开放 skip 和提案审阅 | 并发写测试通过 | 补锁本身对 MCP 也有好处。存储的锁 K1 已补；2026-12-12 修了 F5、开放接口，未提交，见 §16 |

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

## 12. A1 实现记录（2026-12-10）

### 12.1 做了什么

| 项 | 内容 | 备注 |
| --- | --- | --- |
| 新包 | `packages/app-server`（`contribbot-app-server`），只依赖 `contribbot-core` | 包边界测试原本就为它预留了规则：不能依赖 mcp、runner、agent-runtime |
| 命令 | `contribbot-app serve [--port <n>]`；开发时 `pnpm app` | 源码模式用 `contribbot-source` 条件加载 core 源码 |
| 鉴权 | 每次启动生成令牌，写入 `~/.contribbot/app/server.json`（文件 0600、目录 0700）；`Authorization: Bearer`；一次性登录码换 `HttpOnly; SameSite=Strict` cookie | 比较用 `timingSafeEqual`；登录码用过即失效 |
| Host / Origin | Host 只认 `127.0.0.1:<端口>`、`localhost:<端口>`，否则 403；非 GET 请求先查 Origin（没有或等于自身），再因只读返回 405 | 不返回任何 CORS 头 |
| 接口 | `health`、`projects?status=`、`projects/{digest}`、`projects/{digest}/todos?status=`、`projects/{digest}/todos/{todo_id}`、`events` | 返回 `{data, problems, generated_at}`；错误 `{error:{code,message}}` |
| 诊断 | 配置无效、Todo 不可读、巡检记录无效都进 `problems`，对应计数为 `null`，不编造 0 | 单个项目配置坏了返回 422 `project_unreadable` |
| 变更推送 | 递归监听 `projects/v1/`，300 毫秒静默合并，最长 800 毫秒必推；忽略 `*.tmp` 和 `.locks/` | 数据目录不存在时每 2 秒重试，不替你创建 |
| 单实例 | 启动前读 `server.json`，记录的进程还活着就拒绝；退出（Ctrl+C / SIGTERM）时只删除属于自己的记录 | 被强杀留下的旧记录下次启动直接替换 |
| core 小改动 | 新增导出子路径 `contribbot-core/patrol/store`；`todo/file-read` 新增 `readArchivedTodoItems`，`readTodoModel` 改为调用它 | 行为不变，core 23 个测试通过 |
| 根脚本 | `pnpm app`；根 `typecheck` 加入 app-server | — |
| lockfile | `pnpm-lock.yaml` 手工加入 app-server 的 importer（依赖版本照抄 runner 已解析的版本） | 当前环境无法联网解析；`pnpm install --frozen-lockfile --offline` 通过 |

### 12.2 验证（2026-12-10，Linux 临时副本，临时 HOME）

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| `packages/app-server` 测试 | 14 个全部通过，连跑 4 次稳定 | 覆盖 401、403、Origin、登录码、server.json 权限与单实例、端口占用、各接口、诊断、事件推送 |
| 真实数据端到端 | 用真实 MCP（源码，stdio）`todo_add` 写入 2 个 Todo；`contribbot-app serve` 启动后 curl 读到项目和这 2 个 Todo；无令牌 401；伪造 Host 403；第二个实例被拒绝；退出后 `server.json` 已删除 | 事件流在 MCP 再加一个 Todo 时推出 `project_changed`。第一次跑时事件里带了 `.locks/` 锁文件，已改为忽略并补测试 |
| `pnpm app --port <n>` 源码模式 | 正常启动并能读数据 | — |
| 回归 | 根 typecheck 通过；包边界 14 个通过；core 23 个通过；mcp 1521 通过 1 失败（F3，原有）；其余包全部通过 | — |

### 12.3 没做 / 限制

| 项 | 说明 | 备注 |
| --- | --- | --- |
| Todo 实现记录正文 | §4.2 要求详情带实现记录正文和上次缓存的 PR review；记录文件的路径规则还在 mcp 的 `record-files.ts` | A2 已补上，见 §13 |
| 前端 | 没有页面；`/` 只返回一段文字说明 | 数据视图前端另行设计 |
| 写操作 | 全部返回 405 | B1、B2 |
| macOS | 没有在 macOS 上跑过；文件监听在 Linux 上验证 | macOS 的递归监听走系统 FSEvents，需要你在 Mac 上跑一次 `pnpm app` 确认 |
| 旧 Web UI | 仍在，默认端口同为 4173 | A3 移除 |

## 13. A2 实现记录（2026-12-10）

### 13.1 迁入 core 的读取规则

| 规则 | 新位置 | mcp 怎么用 | 备注 |
| --- | --- | --- | --- |
| Todo ref 校验、实现记录路径（`#281` → `todos/281.md`，其他 → `todos/<slug>.md`）、只读读取 | `contribbot-core/todo/refs` | `utils/todo-ref.ts` 改为转出；`RecordFiles.resolveTodoRefPath` 调 `todoRecordPath` | 规则只剩一份 |
| 知识条目列表与读取（`knowledge/<name>/README.md`）、frontmatter 解析 | `contribbot-core/knowledge/entries` | `knowledge.ts` 的列表、`knowledge-resources.ts` 的读取改为调用 core；`utils/frontmatter.ts` 改为转出 | 写入仍在 mcp，知识功能冻结 |
| 一次读出全部上游跟踪源 | `UpstreamStore.snapshot()` | — | 避免分多次读文件时前后不一致 |
| 待决项判断（§4.4） | `contribbot-core/attention` | — | 业务规则放在 core，app-server 只汇总 |

### 13.2 新接口

| 接口 | 返回 | 备注 |
| --- | --- | --- |
| `GET .../todos/{todo_id}` | 多了 `record`：实现记录正文（含上次缓存的 PR review），没有 ref 或文件时为 `null` | 不刷新 PR review，那要调 GitHub |
| `GET .../upstream` | `tracking` 配置；每个跟踪源的版本同步状态、每日 commit 总数、尚未处理（`action` 为空）的 commits | 文件坏了时 `sources: null` 加诊断 |
| `GET .../patrol/latest` | 最近一次巡检的 run_id、状态、时间、报告全文 | 读不了时 `data: null` 加诊断 |
| `GET .../knowledge` | 条目列表；提案各状态计数和待审提案（不含提议正文） | 条目、提案分别读，一个坏了不影响另一个 |
| `GET .../knowledge/{name}` | 单个条目正文 | 设计里没列，前端展示条目需要，顺手加上 |
| `GET /api/v1/attention` | `needs_you` 和 `waiting` 两栏，每项带项目、类型、时间、跳转目标、一句话说明；`waiting` 每项另有 `waiting_on`、`reason` | 只看活跃项目；数据读不了的同时出现在 `problems` 和 `data_problem` 项里 |

### 13.3 待决项的具体判断（对照执行契约 `core/src/execution/contracts.ts`）

只看未结束 Todo 的当前受管执行（有 workflow 且还没有 closure）。

| 类型 | 判断 | 栏 | 备注 |
| --- | --- | --- | --- |
| `tracking_pending` | 配置 `tracking.status` 为 `pending` | 要你处理 | — |
| `execution_control_pending` | 有生效中的暂停或取消请求，且不是已确认停下的暂停 | 要你处理 | 已停下的暂停不再提示 |
| `execution_needs_help` | 有操作状态为 `unknown`；或运行中的委派任务被观察到 `unknown`；或当前计划、当前尝试、当前轮次里某验收项最新一次检查是 `blocked` | 要你处理 | 契约里没有 request_help 字段，用这三种情况代替 |
| `knowledge_proposal_pending` | 有待审知识提案 | 要你处理 | 一个项目合成一项，写明条数 |
| `patrol_failed` | 最近一次巡检状态是 `failed` 或 `partial`，或巡检记录读不了 | 要你处理 | 和巡检编排器判断失败的口径一致 |
| `patrol_awaiting_confirmation` | 最近一次巡检状态是 `awaiting_confirmation` | 要你处理 | **设计外新增**：巡检在等你确认动作，不提示就会一直挂着 |
| `data_problem` | 配置、Todo、上游、知识、巡检文件读不了 | 要你处理 | — |
| `execution_running` | 有操作状态为 `running`（且未被观察到 unknown） | 在等别人 | `waiting_on` 是委派宿主任务（提供方 + 任务 ID），没有委派时是操作者；`reason` 是操作目的 |
| `delivery_awaiting_merge` | 已确认计划里有必需的 `remote_pull` 交付，终点是 `merged`，并且这个 PR 已关联到 Todo | 在等别人 | 本地没有 PR 是否已合并的数据，所以只能说「计划要求合并、PR 已关联、Todo 未结束」；是否真的合并由收尾时 MCP 查询 |
| `upstream_pr_submitted` | 上游跟踪条目状态是 `pr_submitted` | 在等别人 | `waiting_on` 是上游仓库的维护者 |

### 13.4 验证（2026-12-10，Linux 临时副本）

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| core 新测试 | 待决项 8 个、记录与知识读取 2 个，全部通过 | 受管执行状态用真实的 `transitionWorkflow` 命令推出来，不手写 YAML |
| app-server 测试 | 19 个全部通过（A1 14 个 + A2 5 个） | — |
| mcp 回归 | 1521 通过、1 失败（F3，原有）、3 跳过 | 迁移读取规则后 MCP 输出没变 |
| 其余回归 | 根 typecheck 通过；包边界 14、dev-setup 53、core 33、其余包全部通过 | — |
| 真实数据端到端 | 临时 HOME 里用真实 MCP 写 Todo 和知识提案，`contribbot-app serve` 后 curl：Todo 详情带回实现记录正文；`/knowledge` 列出待审提案 `kp-1`；`/attention` 给出 `knowledge_proposal_pending` 和 `tracking_pending`；upstream、patrol 在没有数据时返回空列表和 `not_run`，不报错 | 受管执行相关的待决项只在单元测试里覆盖，没有用真实执行跑过 |

### 13.5 没做 / 限制

| 项 | 说明 | 备注 |
| --- | --- | --- |
| PR 审阅结果、CI 状态 | 本地没有结构化数据，第一期不显示（§4.4 原定） | — |
| 归档项目的待决项 | 不汇总 | 归档项目默认不巡检，同一口径 |
| macOS | 同 §12.3 | — |

## 14. 数据视图前端与 A3 实现记录（2026-12-12）

### 14.1 前端怎么做的

| 项 | 做法 | 备注 |
| --- | --- | --- |
| 位置 | `packages/app-server/public/`：`index.html`、`app.js`（取数、路由、事件）、`view.js`（纯渲染）、`styles.css` | §3 原写「以后的新包（技术选型另定）」。实际只有四个静态文件，没有构建，单独成包反而多一层；以后需要框架或桌面壳时再拆 |
| 依赖 | 无 npm 依赖、无构建步骤 | 浏览器原生 ES 模块 |
| 取数 | 只请求本服务 `/api/v1/*`，用一次性登录换来的 cookie；从不写 | 包边界测试守住：前端脚本只能引用自己的文件 |
| 托管 | app-server 按固定文件清单返回这四个文件，不按路径读目录 | 页面本身不含数据，未登录也能打开，打开后提示用登录地址 |
| 安全头 | CSP：只允许同源脚本、样式、请求，`frame-ancestors 'none'`，另加 `X-Frame-Options: DENY` | 嵌入 Orca 面板（S6）时再放开框架限制 |
| 防注入 | API 返回的所有值都转义；实现记录、巡检报告、知识条目按纯文本显示，不渲染 Markdown | 测试里用恶意标题和记录验证 |
| 实时 | 订阅 `events`，收到 `project_changed` 后 400 毫秒内静默重读当前页；只刷新相关项目 | 侧边栏显示连接状态 |
| 表格 | 每张表最后一列是 Note（备注） | 遵守 CLAUDE.md 的表格规则 |

### 14.2 页面与覆盖

| 页面 | 内容 | 对应旧 Web UI / 做完标准 | 备注 |
| --- | --- | --- | --- |
| 总览 | 计数卡片；「需要你」「在等别人」两张表（点进对应项目、Todo 或分页）；项目卡片，可按 active / archived / all 筛选 | 旧 Overview；退出条件 7 的「待决项」 | 读不了的计数显示 unknown，不显示 0 |
| Todo | 所有活跃项目的 Todo 表：状态、执行阶段、是否受管、分支、记录的下一步或阻塞 | 旧 Todos | 有项目读不了时标「incomplete data」 |
| 巡检 | 每个项目最近一次巡检的状态、运行号、时间 | 旧 Patrol runs | — |
| 项目页 | 分概要（仓库信息、模式、父仓库、追踪、按状态计数）、Todo（可按状态筛选）、上游（版本同步、待决的每日提交）、巡检（报告全文）、知识（条目、待审提案、条目全文） | 旧项目详情；退出条件 7 的「仓库信息」「上游变更」 | 知识只读，提案仍走 MCP |
| Todo 页 | 下一步建议（动作、原因、需要你决定的事、来源表、「未观察工作区」说明）、执行历史、实现记录、Todo 字段 | 退出条件 7 的「Todo」「进度」 | 建议是建议，不是授权；记录的 `next` 单独标注为历史 |

### 14.3 下一步建议进 API

- `GET /projects/{d}/todos/{id}` 新增 `next_suggestion`，与 MCP `todo_context` 用同一个 core `suggestNext`。
- 未结的远程副作用要排在最前（`recover_pending`），所以远程副作用日志的格式和校验从 mcp 迁到 core（`contribbot-core/todo/remote-effects`，只读、不加锁；文件本来就是原子替换）。mcp 的 `RemoteEffects` 只保留加锁写入，读和校验改调 core。
- 日志读不了时 `next_suggestion` 为 null，并在 `problems` 里报 `remote_effects_unreadable`。原因：漏掉一个未结副作用会让建议出错，比不给建议更糟。

### 14.4 A3：删除旧 Web UI

| 改动 | 备注 |
| --- | --- |
| 删除 `packages/web`（server、前端、4 个测试文件） | — |
| 旧测试里 app-server 还没覆盖的三项移植到 app-server：同显示名不同仓库的 digest 区分；巡检 `latest.json` 损坏、路径穿越、报告缺失时报 `patrol_data_unreadable`，且不读外部文件；巡检目录是符号链接时不跟随 | 「不初始化、不改写数据」「健康项目不受坏项目影响」「根目录损坏报错」已由 core `project-read.test.mjs` 覆盖 |
| 根 `package.json` 删 `web` 脚本；`pnpm-lock.yaml` 删 `packages/web` 导入项（离线手改，`pnpm install --offline --frozen-lockfile` 通过） | `yaml` 根包仍在用，包条目不变 |
| `scripts/package-boundaries.test.mjs`：删 web 的依赖规则和「只用指定 core 子路径」测试，新增「前端脚本只引用自己的文件」 | — |
| `docs/development/local-dev-runtime.md`：删「Web UI」一节，本地应用 API 一节补数据视图说明 | `todo-delivery.md`、`todo-control.md` 里的 `node --test packages/web/server.test.mjs` 是当时的验证记录，保留原样 |

### 14.5 验证（2026-12-12，Linux 临时副本）

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| app-server 测试 | 31 个全部通过（服务 25 个 + 纯渲染 6 个） | 新增：前端托管与 CSP、页面脚本只读 `/api/v1`、下一步建议（含未结副作用和日志损坏）、三项移植测试 |
| 浏览器端到端 | 临时 HOME 下 `contribbot-app serve`，在桌面应用内置浏览器打开一次性登录地址：总览、跨项目 Todo、Todo 页（建议 `activate` 带来源）、上游、巡检、知识页均显示真实数据，控制台无错误；另开进程用真实 MCP `todo_add` 加一条 Todo，打开着的 Todo 页约 1 秒内自动多出这一条 | 只在 Linux 开发机上验证；未登录页面靠 HTTP 测试覆盖，没有在浏览器里清 cookie 复查 |
| 全量回归 | typecheck 通过；包边界 13（删 web 规则和 web 子路径测试，加前端自包含测试）、dev-setup 53、core 51、agent-runtime 20、app-server 31、runner 9 + 13 全部通过；mcp 1534 通过、只有已知 F3 失败；Python 123 通过 | mcp 改了远程副作用日志的读取来源，相关测试全过 |

### 14.6 没做 / 限制

| 项 | 说明 | 备注 |
| --- | --- | --- |
| 写操作 | 前端只读；B1/B2 未做 | B1 已补上，见 §15；B2 见 §16 |
| 受管执行的真实数据 | Todo 页的受管执行展示只用单元数据测过 | 等真实受管任务 |
| 移动端、深色模式 | 有基本的窄屏布局和 `prefers-color-scheme` 深色配色，没有专门测 | — |
| macOS | 未在 Mac 上跑 | 两周试用时验收 |

## 15. B1 实现记录（2026-12-12）

### 15.1 做了什么

| 改动 | 文件 | 备注 |
| --- | --- | --- |
| Todo 存储迁入 core（包边界 K3 第一部分） | `core/src/todo/store.ts`、`record-files.ts`、`projection.ts`、`issue-close-journal.ts`，`remote-effects.ts` 加上带锁的写入，`storage/markdown.ts` | mcp 的同名文件改成转发。`applyWorkflow`（受管执行的状态迁移）留在 mcp：它要在本机核对进程和目录身份（`workspace-occupancy`），mcp 的 `TodoStore` 是 core `TodoStore` 的子类，只多这一个方法 |
| Todo 应用服务 | `core/src/todo/service.ts` | 新建（不带 issue 引用）、追加笔记、改状态、取消、归档预览和确认。全部只动本地文件，在 Todo 锁内完成；锁是跨进程的 |
| MCP 工具改调应用服务 | `todo_add`、`todo_update` 的笔记、`todo_archive` | `todo_add` 只剩 GitHub 拉 issue 标题和标签、格式化；归档只剩画表。行为不变：mcp 原有测试一条没改断言 |
| 冲突和找不到的错误类型 | `core/src/todo/errors.ts` | `TodoConflictError`（看到的已过期）、`TodoNotFoundError`。取消时版本号不符、被另一个决定取消过，改为抛冲突错误，消息文字不变 |
| 写接口 | `app-server/src/writes.ts`、`server.ts` | 见 §15.2 |
| 前端写操作 | `public/view.js`、`app.js`、`styles.css` | 见 §15.3 |

### 15.2 接口

前缀 `/api/v1/projects/{digest}/todos`，只接受 `POST`，请求体必须是 `Content-Type: application/json`（普通 HTML 表单发不过来），上限 256 KiB。

| 接口 | 请求体 | 成功返回 | 备注 |
| --- | --- | --- | --- |
| `POST .../todos` | `{text, ref?, request_id?}` | 新建 201；同一 `request_id` 重试、ref 已存在时 200，`outcome` 说明是哪种 | `#123` 或纯数字 ref 拒绝（422）：要拉 GitHub，留给 MCP。新 Todo 是 idea、类型 chore，和 `todo_add` 不带 ref 时一样 |
| `POST .../todos/{id}/status` | `{status, expected_status, expected_lifecycle_revision}` | `{changed, todo}` | 只能改成 idea / backlog / active；结束了的要先在 Agent 里重开；暂停、取消走受管控制 |
| `POST .../todos/{id}/notes` | `{note, expected_lifecycle_revision}` | `{result: appended / already_recorded, todo}` | 写进实现记录，同一条笔记只写一次（和 `todo_update` 同一函数） |
| `POST .../todos/{id}/cancel` | `{decision, expected_lifecycle_revision}` | `{todo}` | 和 `todo_cancel` 同一函数；同一决定重试返回原结果，另一个决定返回 409 |
| `POST .../todos/archive/preview` | `{}` 或 `{"prepare": true}` | `{rows, eligible}` | 不归档。`prepare` 给旧 Todo 补 id，和 `todo_archive prepare=true` 一样 |
| `POST .../todos/archive` | `{selections: [{todo_id, snapshot}]}` | `{results}`，每项 `result`、`note`、`conflict` | 快照对不上的那项失败并标 `conflict: true`，其余照常；批量请求本身返回 200 |

状态码：看到的已过期 409（`conflict`）；Todo 不存在 404；请求体不合格 422（`invalid_request`，逐项说明哪个字段）；领域规则拒绝 422（`rejected`，原文给出规则）；Todo 锁 10 秒拿不到 503（`todo_busy`）；跨域 403；没有令牌 401；不是 JSON 415。

**和设计不同的一处**：§4.3 写的门禁是 `expected_lifecycle_revision`。实现时发现这个版本号只在重开和从归档恢复时才变，改状态不变，所以两个界面同时改状态时，单靠它挡不住后写的盖掉先写的。改状态因此还要带 `expected_status`（调用方看到的状态），对不上就 409。笔记只追加、取消本来就核对决定文字，不需要。

所有写操作都不发网络请求。领取、建 issue、提 PR、评论、同步 fork 在页面上只显示「在 Agent 中执行」的说明。

### 15.3 前端

| 位置 | 写操作 | 备注 |
| --- | --- | --- |
| 项目的 Todos 标签页 | 新建 Todo（可填 ref）；归档：先预览，勾选，再确认 | 每次提交生成一个新的 `request_id`，重试不会建两个。归档结果和新的预览一起显示 |
| Todo 详情 | 改状态（idea / backlog / active 之间）、追加笔记、带理由取消 | 页面记下它看到的状态和版本号；Agent 在这期间改过，就返回 409，页面重新读取并说明「没有保存」 |
| 已归档、没有 id、已结束、暂停或受管的 Todo | 不给对应按钮，写明去 Agent 里做 | 服务端照样会拒绝，按钮只是不误导 |

正在输入或勾选时，文件变化不会自动刷新页面（否则输入会丢），右下角提示「Data changed; press Refresh when done」。写操作自己触发的重新读取会保留其他输入框里的草稿；提交失败（包括 409）时，提交的内容也保留。

### 15.4 验证（2026-12-12，Linux 临时副本）

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| mcp 全套 | 1534 通过，只有已知 F3 失败 | Todo 存储迁入 core、工具改调应用服务之后。两处对 `safeWriteFileSync` 的测试替身改为指向 core 的模块，否则会因为写入已经不走 mcp 而空过 |
| app-server | 38 通过（新增 6 个写接口测试、1 个前端渲染测试，前端脚本测试改为「只访问本服务 /api/v1，只用 POST 写」） | 写接口测试覆盖：新建与 `request_id` 重试、拒绝 issue 引用；过期的状态或版本号 409；笔记只写一次；取消后按预览快照归档，快照不符被拒；跨域、无令牌、非 JSON、超大请求体、非 Todo 路径 |
| 并发 | 通过 | 测试里 API 和另外两个进程（调用 MCP 工具用的同一套 core 函数）各 12 轮，同时给同一个 Todo 加笔记、来回改状态：36 条笔记一条不少、不重复；成功改状态的次数和最终状态的奇偶一致，每次尝试要么成功要么 409 |
| 真实 MCP + API | 通过 | 临时 HOME：API 新建 → MCP `todo_list` 看到 → MCP `todo_update` 改成 backlog 并加笔记 → API 用旧状态改 active 得到 409 → 重新读取后成功 → MCP `todo_context` 看到 API 写的状态，记录里两条笔记都在 |
| 浏览器 | 通过 | 内置浏览器打开真实服务：新建、改状态、加笔记、取消、归档预览和确认都成功；页面打开时用 MCP 改状态，再在页面上点按钮，得到冲突提示、页面重新读取、草稿笔记保留；控制台只有这次故意制造的 409 |
| core | 54 通过（新增 3 个应用服务测试） | 新建与重试、slug 去重、拒绝 issue 引用；过期状态和版本号；笔记只写一次；取消后按快照归档 |
| 全量回归 | typecheck 通过；包边界 13、dev-setup 53、platform 2、agent-runtime 20、core 51（加服务测试后单跑 54）、app-server 38、runner 16 + 13 全部通过；mcp 1534 通过、只有已知 F3 失败；Python 132 通过 | 回归时还没有 core 的服务测试，之后单独跑了 core |

### 15.5 没做 / 限制

| 项 | 说明 | 备注 |
| --- | --- | --- |
| B2 | 上游 daily skip、知识提案的应用和驳回没做 | 已补上，见 §16 |
| K3 其余部分 | `workspace-occupancy`、`issue-close-accounting`、`todo-pull-projection` 还在 mcp；mcp 内部仍经转发文件引用 core；其他 Todo 工具（activate、done、delete、claim、progress）的业务逻辑还在工具函数里 | 见包边界设计 §12 |
| 领域规则拒绝都是 422 | core 的规则错误是普通 `Error`，分不出「规则不允许」和「磁盘写失败」，现在都报 422 并给出原文 | 以后需要时再细分 |
| 同步锁 | Todo 锁是同步等待，等锁期间 app server 不处理别的请求（最长 10 秒） | 本机单用户，影响小 |
| macOS | 未在 Mac 上跑 | 两周试用时验收 |

## 16. B2 实现记录（2026-12-12）

### 16.1 做了什么

| 改动 | 文件 | 备注 |
| --- | --- | --- |
| 知识提案审阅迁入 core，修 F5 | `core/src/knowledge/review.ts`（新） | 应用、驳回、回滚各自整个放在项目锁里：检查还是待审、写知识文件、记录新状态是一步，另一个界面插不进来。记录状态失败时把知识文件改回去。错误类型：找不到 `NotFoundError`，状态不对 `ConflictError`，消息文字和原 MCP 一样 |
| MCP 工具改调 core | `mcp/.../knowledge-evolution.ts` | `knowledge_apply_update`、`knowledge_reject_update`、回滚只剩格式化。mcp 原有 25 个知识测试断言没改 |
| 上游 daily 的单条决定 | `core/src/upstream/store.ts` 的 `decideDailyCommit` | 按上游来源的摘要（不是 owner/repo 字符串）找提交；调用方要带上它看到的动作，对不上 409；同一动作重复提交返回 `changed: false` |
| 写接口 | `app-server/src/writes.ts`、`server.ts` | 见 §16.2。`server.ts` 按项目后面的一段分给 Todo、上游、知识三组 |
| 读接口补字段 | `read-model.ts` | 上游来源带 `digest`（skip 要用）；待审提案带 `proposed_content`（审阅要看内容）。A2 的一个测试原来断言不返回内容，按此改了 |
| 前端 | `public/view.js`、`app.js`、`styles.css` | 见 §16.3 |

### 16.2 接口

| 接口 | 请求体 | 成功返回 | 备注 |
| --- | --- | --- | --- |
| `POST .../upstream/daily/{sha}/skip` | `{source, expected_action}` | `{source, commit, changed}` | `sha` 必须是完整小写 40 或 64 位；`source` 是读接口给的来源摘要；`expected_action` 是页面看到的动作，未决定时为 `null`。只做 skip；标成 todo / issue / PR 会建 GitHub 对象，留给 MCP 的 `upstream_daily_act` |
| `POST .../knowledge/proposals/{id}/apply` | `{}` | `{proposal, applied_at}` | 只有待审的能应用；create 目标已存在、append / revise 目标不存在时 422，知识文件不动 |
| `POST .../knowledge/proposals/{id}/reject` | `{reason?}` | `{proposal}` | 理由最多 2000 字，可省 |

状态码沿用 §15.2：已被别人决定或审阅过 409；提交或提案不存在 404；请求体不合格 422。

和 §4.3 的差别：skip 的门禁写的是「版本号」，上游提交没有版本号，改为带「看到的动作」，效果相同。

### 16.3 前端

| 位置 | 写操作 | 备注 |
| --- | --- | --- |
| 项目的 Upstream 标签页 | 每条待处理的 daily commit 一个 Skip 按钮 | 其他动作显示「在 Agent 中执行」 |
| 项目的 Knowledge 标签页 | 每个待审提案可以展开看内容；Apply（先确认）；填理由后 Reject | 结果提示只显示在所在面板 |

### 16.4 验证（2026-12-12，Linux 临时副本）

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| app-server | 42 通过（新增 3 个写接口测试、1 个前端渲染测试） | skip：过期视图 409、重复 skip 返回 `changed: false`、未知提交或来源 404、短 sha 或缺 `expected_action` 422、skip 以外的动作 404；应用和驳回各一次、二次 409、知识文件和记录的状态一致 |
| F5 并发 | 通过 | API 按顺序应用 10 个提案，另一个进程（调 MCP 用的同一个 core 函数）倒序驳回同样 10 个：每个提案恰好被一方决定；已驳回的没有知识文件，已应用的都有 |
| core | 57 通过（新增 3 个） | 应用写一个出处脚注、追加不叠脚注；驳回、回滚核对状态；create 撞上已有条目时文件和状态都不动；`decideDailyCommit` 找不到、过期、重复 |
| mcp 知识测试 | 25 通过 | 断言没改 |
| 浏览器 | 通过 | 内置浏览器、临时 HOME：skip 一条提交后从待处理消失，`upstream.yaml` 里动作为 skip；应用 kp-2 生成 `knowledge/browser-check/README.md`，带出处脚注；带理由驳回 kp-3，理由写进提案；最后只剩 kp-1 待审。控制台的错误是之前重启服务时的连接拒绝和登录前的 401，不是这些请求 |
| 全量回归 | typecheck 通过；包边界 13、dev-setup 53、platform 2、agent-runtime 20、core 57、app-server 42、runner 16 + 13 全部通过；mcp 1534 通过、只有已知 F3 失败；Python 132 通过 | 和 B1 后一致，只多了 core 3 个、app-server 4 个 |

### 16.5 没做 / 限制

| 项 | 说明 | 备注 |
| --- | --- | --- |
| 回滚 | core 有回滚，API 和页面没开放 | §4.3 没列；需要时加一个接口即可 |
| 批量跳过噪音 | `upstream_daily_skip_noise` 要判断哪些是噪音，留给 Agent | 「工具不做定性」 |
| 同步锁 | 和 B1 一样，等锁时 app server 不处理别的请求 | 本机单用户，影响小 |
| macOS | 未在 Mac 上跑 | 两周试用时验收 |
