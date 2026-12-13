# 包边界与运行形态设计

日期：2026-12-06，Asia/Shanghai。
状态：**设计已定**，§7 的 D1–D4 用户 2026-12-06 按建议确认。本文不授权开发、不发布、不改数据；开发按 §6 分期另行开始。
上位文档：[1.0 做完标准](2026-12-04-v1-definition-of-done.md) §6 架构项「包边界与发布形态」。
相关：[本地应用 API 设计](2026-12-05-local-app-api-design.md) D2（存储迁入 core，已定）、
[Provider 层设计](2026-12-04-provider-layer-design.md) D1（Python 通过 `contribbot-run provider exec` 调 TS，已定）、
[工具分层设计](2026-12-05-tool-layering-design.md)。

## 0. 名词解释

| 词 | 意思 | 备注 |
| --- | --- | --- |
| 包 | monorepo 里 `packages/` 下的一个目录，有自己的 `package.json` | Python 的 `packages/agent` 也算一个包 |
| 源码运行 | 不先构建，直接用 tsx 运行 `src/*.ts` | 现在所有入口都这样跑 |
| 构建产物（dist） | `pnpm build` 编译出的 `.js` 文件 | 现在的启动脚本明确拒绝使用 dist |
| 打包进去（bundle） | 构建时把内部包的代码直接合进产物，而不是运行时再去找这个包 | 发布到 npm 时，私有包只能这样带上 |
| 使用副本 | 一份专门拿来日常使用的代码副本，固定在某个提交上，和开发用的目录分开 | 本文新提的概念，见 D2 |

## 1. 要回答的问题

做完标准里这一项原本写的是：「`contribbot-mcp` 依赖私有的 `workspace:*` 包，tsdown 又不打包 node_modules；调整包边界时就定下 mcp 是单一可发布产物」。核对后发现问题不止于此，可以拆成三个：

1. **代码放哪**：每个包负责什么、谁能依赖谁。本地应用 API 已经定了「存储迁入 core」，要把它落到具体文件。
2. **1.0 怎么跑起来**：你在 macOS 上用两周时，MCP 服务、`contribbot-exec`、`contribbot-run`、巡检、本地 API 从哪里启动。
3. **以后怎么发布**：只做决定、不执行，避免现在的结构把以后堵死。

按你定的优先级，前两个是架构问题，第三个是交付问题，只定方向。

## 2. 现状（2026-12-06 源码核对）

### 2.1 包

| 包 | npm 名 | 私有 | 负责什么 | 依赖的内部包 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `platform` | contribbot-platform | 是 | 本机进程身份与观察 | — | 不含 Agent 和业务 |
| `core` | contribbot-core | 是 | 仓库身份与配置、项目扫描、Todo 读取与锁、Consult、执行契约 | platform（只用类型） | 存储大多还不在这里 |
| `agent-runtime` | contribbot-agent-runtime | 是 | Provider、进程、传输、沙箱探测 | platform | Provider 设计要在这里加 `acp/`、`sandbox/` |
| `runner` | contribbot-runner | 是 | `contribbot-run`：Consult 启动、观察、恢复 | core、agent-runtime | 以后加 `provider exec` |
| `mcp` | contribbot-mcp | **否**，0.0.3 | MCP 服务、81 个工具、`contribbot-exec`、GitHub/GitLab 客户端、**几乎全部本地存储** | core、platform | 存储共 6407 行（含测试） |
| `web` | contribbot-web | 是 | 旧的只读 Web UI | core | **2026-12-12 已删除**（本地 API 设计 A3）；数据视图改由 app-server 托管 |
| `agent` | contribbot-agent（PyPI 名） | 未发布 | Python 巡检、隔离修复 | 通过 MCP 调 TS | 用 uv 管理 |

`scripts/package-boundaries.test.mjs` 已经用测试守住依赖方向：mcp 不能依赖 runner 和 agent-runtime；core 不能依赖 mcp、runner、agent-runtime；core 只能以「仅类型」方式引用 platform。这套机制好用，本文只往里加规则。

### 2.2 入口和启动方式

| 入口 | 现在怎么启动 | 备注 |
| --- | --- | --- |
| MCP 服务 | `scripts/dev-mcp.mjs` 用 tsx 跑 `packages/mcp/src/mcp/index.ts`；`dev:setup` 把它写进 Codex 的 `config.toml` | 只注册了 Codex，没有注册其他宿主 |
| `contribbot-exec` | `skills/todo/scripts/contribbot-exec.mjs`，源码运行 | 不在源码目录里就直接报错，「不回退到 dist、PATH 或网络」 |
| `contribbot-run` | `skills/consult/scripts/contribbot-run.mjs`，源码运行 | 同上 |
| Python 巡检 | `uv run --project packages/agent contribbot patrol`；它找 MCP 时先找源码，**找不到就用 `npx -y contribbot-mcp@latest`** | 见 §2.3 |
| Claude Code 插件 | `.mcp.json` 写的是 `npx -y contribbot-mcp@latest` | 见 §2.3 |
| 本地 API | 还不存在 | 设计里是 `contribbot-app serve` |

技能通过软链接放进 `~/.agents/skills`，所以改了源码，正在用的技能和工具立刻跟着变。

### 2.3 发现的问题

| # | 问题 | 依据 | 影响 | 备注 |
| --- | --- | --- | --- | --- |
| P1 | **npm 上的 `contribbot-mcp` 是 0.0.3，发布于 2026-03-22**，早于 core 拆分、schema v3、Todo 六态和受管执行 | `npm view contribbot-mcp`；`packages/mcp/package.json` 最后一次改版本号是 3 月 22 日 | `.mcp.json` 和 Python 的兜底都会悄悄拉起这个旧版本，它不认识现在的数据布局，可能按旧格式写文件 | 你已决定不做旧格式迁移，所以旧版本写出的东西新版本也不会读 |
| P2 | 现在的源码**发不出去**：mcp 依赖 `contribbot-core`、`contribbot-platform`，这两个都是私有包，npm 上不存在；tsdown 又设置了 `skipNodeModulesBundle`，不会把它们打包进去 | `tsdown.config.ts`；`npm view contribbot-core` 返回 404 | 只影响以后发布；1.0 不发布就不是阻塞 | 做完标准原来记的就是这一条 |
| P3 | 本地存储几乎都在 mcp 包里 | `packages/mcp/src/core/storage/` | 本地 API、巡检读取都只能依赖 mcp，方向反了 | 本地 API D2 已定迁入 core |
| P4 | 三个启动脚本几乎一样：`dev-mcp.mjs`、`contribbot-exec.mjs`、`contribbot-run.mjs`，后两个把名字替换掉以后只差 10 行 | 逐行比对 | 以后改启动方式（例如改用使用副本）要改三处；本地 API 还会再加一个 | — |
| P5 | 用源码运行，开发中的改动会立刻影响正在使用的工具 | §2.2 | 两周真实使用期间，你一边修缺陷一边用，用的到底是哪个版本说不清；做完标准要求「修复后重新计时」，需要能说清在用哪个版本 | 见 D2 |
| P6 | 其他包的编译依赖 `packages/mcp/node_modules/typescript` | `scripts/compile-package.mjs` | 隐藏依赖：mcp 一旦不再装 typescript，其他包都编译不了 | 小问题 |
| P7 | 仓库根目录的 `CLAUDE.md` 还在描述只有 `packages/mcp` 的旧结构，数据目录也是旧的 `~/.contribbot/{owner}/{repo}/` | 对比 §2.1 | 宿主 Agent 读到的项目说明是过时的 | 属于文档，放最后 |

## 3. 目标包结构

### 3.1 各包职责

| 包 | 负责 | 不负责 | 可依赖 | 备注 |
| --- | --- | --- | --- | --- |
| `platform` | 本机进程身份与观察 | Agent、业务 | — | 不变 |
| `core` | 领域模型、契约、**本地存储**、**应用服务**（返回结构化数据，不返回 Markdown） | 联网、MCP 协议、HTTP、启动 Agent | platform（仅类型）、yaml、zod | 吸收 mcp 的本地存储 |
| `agent-runtime` | ACP 客户端、沙箱包装与探测、环境变量构造、脱敏 | 业务状态 | platform | 按 Provider 设计扩展 |
| `runner` | `contribbot-run`：Consult 编排、`provider exec` | MCP 协议、GitHub | core、agent-runtime | 不变 |
| `mcp` | MCP 外壳、工具分组、GitHub/GitLab 客户端、「GitHub 加本地」的联动写入、`contribbot-exec` | 本地存储的读写细节 | core、platform | 瘦身 |
| `app-server`（新） | `contribbot-app`：HTTP 路由、鉴权、变更推送、托管前端 | 业务规则、GitHub | core | 本地 API 设计 A1 新建 |
| 前端（以后） | 渲染视图 | 直接读文件 | 只用 API 和 core 导出的类型 | 技术选型另定 |
| `agent`（Python） | 巡检、隔离修复的编排 | 自己实现 Provider | 通过 MCP 读写数据，通过 `contribbot-run provider exec` 调 Agent | 功能冻结 |
| `web` | — | — | — | 删除 |

依赖方向（箭头指向被依赖的一方）：

```
mcp ────────┐
app-server ─┼─▶ core ─▶ platform（仅类型）
runner ─────┘     ▲
   └──▶ agent-runtime ─▶ platform
Python agent ─(stdio MCP)─▶ mcp
Python agent ─(子进程)───▶ runner
```

### 3.2 core 不联网

core 里不放 GitHub 客户端，也不调用 `gh`。需要远程数据的工具（例如 `upstream_daily` 拉上游提交、`pr_create` 建 PR），由 mcp 先完成远程调用，再把**拿到的数据**交给 core 的应用服务去写本地记录。

这样做的理由：
- 本地 API 已定「界面不发起 GitHub 操作」，app-server 依赖 core 时不会被带进网络访问。
- core 的测试不需要模拟网络。
- 「远程已写、本地没写」这类不一致的处理（现在的 `issue-close-journal`、`remote-effects`）留在 mcp，和发起远程写入的代码放在一起；它们的**本地日志文件**的读写迁到 core。

边界测试加一条：core 的依赖和源码里不能出现 GitHub 客户端（`ofetch`、`@octokit/*`、对 `gh` 的进程调用）。

### 3.3 存储迁移清单

和本地 API 的分期对齐，分两批。迁移时 mcp 里留一个只做转发的旧文件（像现在的 `todo-lock.ts` 那样），测试全绿后再删。

| 存储 | 第几批 | 依据 | 备注 |
| --- | --- | --- | --- |
| `upstream-store`、`patrol-store`、`knowledge-proposal-store`、`sync-report-store` | 第一批（本地 API A2） | API 的只读视图要用 | 迁移时补上跨进程锁（API 设计 §2 发现上游和知识提案没有锁） |
| `todo-store`、`todo-projection`、`todo-pulls`、`todo-pull-projection`、`record-files`、`repo-config`、`workspace-occupancy` | 第二批（本地 API B1） | API 的本地写操作要用 | Todo 锁已经在 core |
| `issue-close-journal`、`issue-close-accounting`、`remote-effects` | 第二批，只迁本地文件读写 | §3.2 | 远程调用留在 mcp |
| `bounty-store` | 不迁 | Bounty 冻结且默认隐藏，没有别的包读它 | 留在 mcp 的 bounty 工具组里 |
| 知识条目的读取（`tools/core/knowledge.ts`、`knowledge-resources.ts` 的读取部分） | 第二批（2026-12-06 实施 K1 时补上） | 本地 API 的知识视图要列出知识条目，不只是提案 | 原清单漏了；它依赖 `repo-config`，所以跟第二批一起迁 |

## 4. 1.0 的运行形态

### 4.1 三种办法

| 办法 | 含义 | 好处 | 代价 | 备注 |
| --- | --- | --- | --- | --- |
| A. 源码运行，直接用开发目录 | 现状 | 不用构建；改了立刻生效 | P5：在用的版本随时变；两周试用说不清用的是哪个版本 | — |
| B. 源码运行，用**使用副本** | 用 `git worktree` 再检出一份代码，固定在一个候选提交上；`dev:setup` 指向这份副本 | 开发目录随便改，不影响在用的工具；换版本就是把副本切到新提交，重新计时有明确起点；不需要构建，现有启动脚本「只用源码」的做法不变 | 副本也要 `pnpm install`；换版本多一步 | **已选**（D2） |
| C. 本地构建产物 | `pnpm build` 后从 dist 运行 | 启动快；和以后发布的形态一致 | 现有启动脚本特意拒绝 dist，要改；还要先解决 P2 的打包问题 | 留到发布阶段 |

`git worktree` 是 git 自带的功能：同一个仓库同时检出到两个目录，各自停在不同的提交上，共用同一份提交历史。

### 4.2 做法（办法 B，D2 已定）

1. 新增一个共用的源码启动模块，例如 `scripts/source-launch.mjs`，负责「确认在 contribbot 源码目录里、检查依赖、注册 tsx、运行入口」。`dev-mcp.mjs`、两个技能里的启动脚本、以后的 `contribbot-app` 都只是调用它的几行代码（解决 P4）。
2. `dev:setup` 增加 `--checkout <目录>`：MCP 注册、技能软链接都指向这个目录，而不是脚本所在的目录。不传时行为不变。
3. 试用时：在使用副本里切到候选提交、`pnpm install`、`pnpm dev:setup --checkout <副本目录>`。修完缺陷后把副本切到新提交，记下提交号，重新计时。
4. 去掉所有 `npx -y contribbot-mcp@latest` 兜底（解决 P1）：
   - Python 找不到源码时直接报错，说明原因，和技能启动脚本一致。
   - `.mcp.json` 改为不依赖 npm 的写法，或者先删掉，由 `dev:setup` 负责注册。插件打包已经定为推迟，这里只要求它不再拉旧版本。

### 4.3 宿主注册

`dev:setup` 现在只写 Codex 的配置。按「主 Agent 不绑定单一 Agent」的原则，至少还要能注册一个宿主。

两周试用用哪个宿主，取决于你在 macOS 上的习惯，不需要现在定。本文只要求：注册逻辑按宿主拆开，加一个宿主只加一个模块；技能放在 `~/.agents/skills` 这个跨宿主目录，各宿主是否都读这个目录，在 macOS 真机试用时核实。

K2 实施时改为：每个宿主把技能链接到自己文档写明的目录（Codex 用 `~/.agents/skills`，Claude Code 用 `~/.claude/skills`），见 §11.2 F7。

## 5. 以后的发布形态（只定方向）

| 项 | 方向 | 理由 | 备注 |
| --- | --- | --- | --- |
| npm 包数量 | **一个**包，带多个命令：MCP 服务、`contribbot-exec`、`contribbot-run`、`contribbot-app` | 内部包都是私有的，分开发布要维护多个版本号和兼容关系；一个人维护，一个版本号最简单 | 包名到发布时再定；`contribbot-mcp` 这个名字已被 0.0.3 占用，可以继续用，也可以换 |
| 内部包 | 构建时打包进去，不单独发布 | 解决 P2 | tsdown 对 `contribbot-*` 关闭「跳过打包」 |
| 版本号 | 整个产品一个版本号；内部包保持 0.0.0 私有 | 同上 | — |
| Python 巡检 | 1.0 不发布，只在源码目录用 `uv run` | 功能冻结；Provider 已改为调用 TS | 以后是否用 TS 重写巡检，另议 |
| 技能和插件 | 按 Agent Plugins 标准打包 | 做完标准 §4 已定为推迟 | — |

## 6. 分期

| 期 | 内容 | 完成标准 | 备注 |
| --- | --- | --- | --- |
| K0 | 去掉 npx 兜底；typescript 挪到根目录；共用源码启动模块；边界测试加上 app-server 和「core 不联网」两条规则 | `pnpm test` 全绿；断开源码时 Python 巡检报错而不是拉 npm | **已实现，已提交**（2026-12-06，分支 `package-boundary-k0-k2`，见 §9） |
| K1 | 第一批存储迁入 core | mcp 测试全绿；core 能读上游、巡检、知识提案 | **已实现，已提交**（2026-12-06，分支 `package-boundary-k0-k2`，见 §10）。原计划和本地 API A2 一起做，实际先单独做了存储部分，A2 的接口还要等 A1 |
| K2 | `dev:setup --checkout`；注册逻辑按宿主拆开 | 在 macOS 上用使用副本跑通一次 MCP、`contribbot-exec`、`contribbot-run` | **已实现，已提交**（2026-12-06，分支 `package-boundary-k0-k2`，见 §11）。完成标准要在 macOS 上验，尚未做；Linux 临时 HOME 里已跑通 |
| K3 | 第二批存储迁入 core；应用服务替代工具函数里的业务逻辑 | mcp 的工具只剩「解析参数、调应用服务、格式化 Markdown」 | 和本地 API B1 一起做。2026-12-12 做了第一部分（Todo 存储 + B1 用到的应用服务），见 §12；同日收尾（删转发文件、再迁两个模块、三个工具改调应用服务），见 §13。未提交 |
| K4 | 打包内部包、发布 | — | 交付阶段，1.0 不做 |

`CLAUDE.md` 的结构说明（P7）放在 K3 之后更新，那时包结构才稳定。2026-12-12 已随 K3 收尾更新，见 §13。

## 7. 决策（用户 2026-12-06 全部按建议确认）

| # | 问题 | 背景 | 结论 | 备注 |
| --- | --- | --- | --- | --- |
| D1 | 包结构 | §3：core 吸收本地存储和应用服务；GitHub 客户端只在 mcp；新建 app-server；删除 web | **按 §3 定**，core 不联网 | Bounty 存储不迁 |
| D2 | 1.0 怎么跑 | 现在直接用开发目录跑源码，两周试用期间说不清在用哪个版本 | **源码运行 + 使用副本**（办法 B） | 不需要构建，现有「只用源码」的做法不变 |
| D3 | 去掉 npx 兜底 | `.mcp.json` 和 Python 都会悄悄拉 3 月的 0.0.3 | **去掉**，找不到源码就报错 | 放在 K0，随时可做 |
| D4 | 以后的发布形态 | 现在只定方向 | **一个 npm 包、多个命令，内部包打包进去**；Python 1.0 不发布 | 包名发布时再定 |

## 8. 依据与限制

- 依据：各包 `package.json`、`packages/mcp/tsdown.config.ts`、`scripts/package-boundaries.test.mjs`、`scripts/compile-package.mjs`、`scripts/dev-setup.mjs`、`scripts/dev-mcp.mjs`、`skills/*/scripts/*.mjs`、`packages/agent/src/contribbot_agent/mcp_client.py`、`.mcp.json`、`.claude-plugin/*.json` 的静态阅读；`npm view contribbot-mcp`（0.0.3，2026-03-22）和 `npm view contribbot-core`（404），2026-12-06 查询。
- 没有实际构建 mcp 去确认产物里的 `import 'contribbot-core'`；P2 是根据 tsdown 配置推断的，发布阶段要实测。
- 没有核实各宿主是否都读 `~/.agents/skills`，留到 macOS 真机试用。
- 没有核实 0.0.3 实际会写哪些文件；P1 的风险判断依据是它早于 schema v3。

## 9. K0 实施记录（2026-12-06，提交 b985ba2）

### 9.1 改了什么

| 改动 | 文件 | 备注 |
| --- | --- | --- |
| 新增共用源码启动模块 | `scripts/source-launch.mjs` | 检查源码目录标记、入口文件、tsconfig、tsx，然后在同一进程里运行；不回退 dist、PATH、网络 |
| 三个启动脚本改为调用它 | `scripts/dev-mcp.mjs`、`skills/todo/scripts/contribbot-exec.mjs`、`skills/consult/scripts/contribbot-run.mjs` | 技能启动脚本在导入共用模块**之前**先确认根目录 `package.json` 名为 `contribbot`，复制出去的技能仍然报「不在源码目录里」 |
| `dev:setup` 要求共用模块存在 | `scripts/dev-setup.mjs` | 缺文件时不改配置；测试夹具同步复制 |
| Python 改用 `scripts/dev-mcp.mjs` 启动 MCP，去掉 npx 兜底 | `packages/agent/src/contribbot_agent/mcp_client.py`、新测试 `tests/test_mcp_client.py` | 见 9.2 的 F1 |
| 删除 `.mcp.json` | 仓库根目录 | 相关文档改为说明 npm 版本过旧：`docs/development/local-dev-runtime.md`、`docs/platforms.md`、`CONTRIBUTING.md` |
| TypeScript 挪到根目录开发依赖 | `package.json`、`pnpm-lock.yaml`（只加 3 行）、`scripts/compile-package.mjs`、`scripts/package-boundaries.test.mjs` | mcp 自己的 TypeScript 依赖保留 |
| 边界测试加规则 | `scripts/package-boundaries.test.mjs` | app-server 只能依赖 core，其他包都不能依赖它（`packages/app-server` 建好后生效）；core 的运行依赖只允许 platform、yaml、zod；core 源码不能用网络模块、`fetch`，不能调用 `gh`、`glab`、`curl`、`wget`；`node:net` 只能用 `isIP` 一类地址判断 |

### 9.2 实施中的发现

| # | 发现 | 处理 | 备注 |
| --- | --- | --- | --- |
| F1 | Python 巡检原来在源码目录里也不走 `dev-mcp.mjs`，而是直接用 tsx 运行 `index.ts`，没有注册源码解析钩子，`contribbot-core` 会解析到 **`packages/core/dist`**（实测确认）。dist 不存在就启动失败，存在但过期就悄悄用旧代码 | 已改为 `node scripts/dev-mcp.mjs` | 这是 §2.3 之外的第四个启动入口，比 P1 更隐蔽 |
| F2 | Node 26 对 `module.register()` 发出弃用警告（DEP0205），警告写进 stderr，导致 `dev-exec.test.mjs` 一项断言失败 | 未处理 | tsx 的 `register` 内部也用它，单改我们自己的调用去不掉警告。Node 22/24 下没有这个问题 |
| F3 | 改动前就有的失败：`upstream-sync-check.test.ts` 的「不读取链接的同步历史文件」 | 未处理 | 和 K0 无关，改动前后结果一样 |
| F4 | 改动前就有的失败：`data-reset.test.mjs` 的「临时目录别名」，它按 TAP 格式匹配子进程输出，Node 23 起默认输出格式变了 | 未处理 | 同上；Node 22 下应该能过，没有实测 |

### 9.3 验证

在一份源码副本里运行（Linux arm64、Node 24.23.0、pnpm 10.34.9，原仓库目录没有安装依赖），改动前后各跑一遍：

| 检查 | 改动前 | 改动后 | 备注 |
| --- | --- | --- | --- |
| `test:boundaries` | 11 通过 | 14 通过 | 新增 3 项；另外往 core 里分别注入 `fetch`、`node:net` 的 `connect`、调用 `gh`、`node:https`，四种都被拦下 |
| `test:dev-setup` | 44 通过 | 44 通过 | — |
| `test:data-reset` | 11 通过 1 失败 | 11 通过 1 失败 | F4 |
| 各包 `test` | mcp 1422 通过 1 失败；其余全过 | 相同 | F3 |
| `typecheck` | 通过 | 通过 | — |
| `agent:test`（Python） | 118 通过 | 122 通过 | 新增 4 项 |
| `test:dev-exec-smoke`、`test:execution-smoke` | 没跑 | 通过 | 走真实的技能启动脚本 |
| Python 客户端实际启动 MCP | — | 经 `dev-mcp.mjs` 启动，列出 81 个工具；临时 HOME 下没有生成任何文件 | — |
| pnpm 10 下 `--frozen-lockfile` 和 `--lockfile-only` | — | 锁文件不需要再改 | pnpm 9 会删掉 `libc` 字段，所以没有用它生成的锁文件 |

没有在 macOS 上验证。

## 10. K1 实施记录（2026-12-06，提交 973d530）

### 10.1 改了什么

| 改动 | 文件 | 备注 |
| --- | --- | --- |
| 四个存储迁入 core | `core/src/upstream/store.ts`、`upstream/sync-reports.ts`、`patrol/store.ts`、`knowledge/proposals.ts` | 读写逻辑原样搬过来；文件格式不变 |
| 存储依赖的小工具和枚举一起迁 | `core/src/storage/files.ts`（`safeWriteFileSync`）、`storage/local-date.ts`（`todayDate`）、`storage/paths.ts`（加 `validatePathSegment`）、`upstream/enums.ts`、`knowledge/enums.ts` | mcp 原来的定义改成转发，只保留一份实现 |
| 写入加跨进程锁 | 同上四个存储 | 用 Todo 已在用的项目锁（`withTodoLock`，同一个项目目录）；`remote-effects` 早就这样用。同进程可重入，所以嵌套调用不会自己卡住 |
| 只改已有条目的操作，没有数据时不建目录 | `UpstreamStore` 的 update 类方法、`KnowledgeProposalStore` 的批准、驳回、回滚 | 拿锁会创建项目目录和 `.locks`；没有数据时直接返回原来的结果（或原来的「找不到」错误），不让一次拼错的调用留下空项目目录 |
| 新增读取最近一次巡检 | `PatrolStore.readLatest()` | 从旧 Web UI 的 `readPatrol` 移植：没跑过返回 `not_run`；只有旧的 `latest.md` 返回 `unknown`；记录损坏、运行 ID 不安全、报告缺失都抛错，由调用方报诊断，不显示空巡检 |
| core 根导出 | `core/src/index.ts` | 本地 API 只依赖 core 就能读上游、巡检、知识提案 |
| mcp 留转发文件 | `mcp/src/core/storage/` 下四个文件，以及 `utils/fs.ts`、`utils/config.ts`、`utils/format.ts`、`enums.ts` 里的对应部分 | 照 `todo-lock.ts` 的做法标了 `@deprecated`。mcp 现有测试经转发文件跑，证明行为没变；转发文件和调用方改直接引用 core，放到 K3 一起清理 |
| core 新测试 | `core/test/stores.test.mjs` | 4 项：core 读三类数据；巡检指针的三种异常；空数据的 update 不建目录；4 个进程同时各写 15 次，上游提交和提案编号一条不丢、不重复 |

### 10.2 实施中的发现

| # | 发现 | 处理 | 备注 |
| --- | --- | --- | --- |
| F5 | 知识提案的「应用」分三步：检查提案还是待审、写知识文件、把提案标成已应用。存储层的锁只保护最后一步；如果界面在中间驳回了它，知识文件已经改了，提案却是已驳回 | 已修（2026-12-12） | 现在只有 MCP 一个写入方，不会发生。本地 API 开放审阅（B2）之前，要把这三步整体放进锁里；计划随 K3 把这段逻辑挪进 core 时一起做。回滚同理。**2026-12-12 已修**，见 §12.5 |
| F6 | §3.3 的清单漏了知识条目本身的读取（不是提案） | 已补进 §3.3，放第二批 | 它依赖 `repo-config` |

### 10.3 验证

在源码副本里运行（Linux arm64、Node 24.23.0、pnpm 10.34.9），和 K0 完成后的结果对比：

| 检查 | K0 之后 | K1 之后 | 备注 |
| --- | --- | --- | --- |
| `typecheck` | 通过 | 通过 | 五个 TS 包 |
| `test:boundaries` | 14 通过 | 14 通过 | 「core 不联网」规则也扫到了新迁入的代码 |
| core `test` | 19 通过 | 23 通过 | 新增 4 项（§10.1）。把锁临时从构建产物里去掉后，并发那一项失败（`knowledge.proposals.yaml.tmp` 撞车），恢复后通过 |
| mcp `test` | 1422 通过、1 失败、3 跳过 | 相同 | 唯一的失败还是 F3，报错原文一字不差 |
| 其余包 `test` | 全过 | 全过 | platform、agent-runtime、runner、web |
| `test:dev-setup` | 44 通过 | 44 通过 | — |
| `test:data-reset` | 11 通过 1 失败 | 相同 | F4 |
| `test:dev-exec-smoke`、`test:execution-smoke` | 通过 | 通过 | 一个走源码技能脚本，一个走构建产物 |
| 源码 MCP 实际启动 | 列出 81 个工具 | 相同；`project_list` 正常返回，临时 HOME 下没有生成文件 | 源码运行时 `contribbot-core` 解析到 `src`，和测试走 `dist` 是两条路，两条都验证了 |

F3 的失败点在 `SyncReportStore.list()`：`sync/` 下旧版 `.md` 只计数，被换成链接也不会拒绝。这段代码现在归 core，修复仍然不在 K1 范围内。

没有在 macOS 上验证。

## 11. K2 实施记录（2026-12-06，提交 a15c93c）

### 11.1 改了什么

| 改动 | 文件 | 备注 |
| --- | --- | --- |
| 每个宿主一个模块 | `scripts/dev-hosts/codex.mjs`、`claude-code.mjs`、`index.mjs`、`shared.mjs` | 统一接口：`locate`（配置和技能目录在哪）、`planRegister`、`planUnregister`。加宿主只加一个文件，在 `index.mjs` 登记 |
| Codex 逻辑原样搬进模块 | `codex.mjs` | 行为不变；原有 44 项安装测试的断言没有改，全部通过（只改了导入行和 `dev-exec` 测试夹具） |
| 新增 Claude Code | `claude-code.mjs` | 写 `~/.claude.json` 顶层 `mcpServers.contribbot`（设了 `CLAUDE_CONFIG_DIR` 就写 `$CLAUDE_CONFIG_DIR/.claude.json`），即 `claude mcp add --scope user` 写的位置。技能链接到 `~/.claude/skills`。拒绝远程条目和已启用的 contribbot 插件；目录级（local scope）条目和 checkout 里的 `.mcp.json` 只提示 |
| 所有宿主一个事务 | `scripts/dev-setup.mjs` | 原有的快照核对、备份、写后验证、失败回滚改成对所有选中宿主一起做；任何一个宿主写失败，前面已写的宿主也撤回 |
| `--checkout <目录>` | 同上 | MCP 注册和技能链接都指向该目录。先确认它是 contribbot 源码（根 `package.json` 的 name）。打印该目录的提交号，有未提交改动时提示 |
| `--host <id>` | 同上 | 可重复；`all` 为全部。不传时只有 Codex，和以前一样 |
| 锁文件挪位置 | 同上 | 从 `$CODEX_HOME/.contribbot-dev-setup.lock` 改为 `~/.contribbot-dev-setup.lock`，所有宿主共用一把 |
| 两个宿主的技能目录是同一个物理目录时 | 同上 | 按真实路径去重，只建一套链接 |
| 测试 | `scripts/dev-setup.test.mjs`（+9 项）、`scripts/dev-exec.test.mjs`（测试夹具多复制 `dev-hosts/`） | 见 §11.3 |
| 文档 | `docs/development/local-dev-runtime.md`「宿主与使用副本」「Claude Code」两节、`CONTRIBUTING.md`、`docs/development/worktree-workflow.md` | 使用副本的建立、升级、切回流程；锁文件新位置 |

### 11.2 实施中的发现

| # | 发现 | 处理 | 备注 |
| --- | --- | --- | --- |
| F7 | §4.3 原想所有宿主共用 `~/.agents/skills`，但 Claude Code 的用户级技能目录是 `~/.claude/skills` | 每个宿主链到自己的目录；同一个物理目录时只链一次 | 各宿主会话里能否真正发现这些技能，仍要在 macOS 真机核实 |
| F8 | Claude Code 运行中会改写 `~/.claude.json`。在临时 HOME 里跑一次 `claude mcp get`，文件里就多了账号、启动时间等字段 | setup 写前核对文件没变，变了就拒绝、提示重跑；文档要求先退出 Claude Code。移除时只删自己的条目，这些字段原样保留（已验证） | 核对和写入之间仍有极短的窗口，Claude Code 若恰好在这时写回，可能盖掉我们的条目；用 `dev:check` 或 `claude mcp get contribbot` 发现 |
| F9 | 仓库技能的 frontmatter 名字带冒号（如 `contribbot:todo`），Claude Code 是否接受这种名字没有核实 | 未处理 | 需要登录的 Claude Code 会话才能看技能列表，这一步留给你在 macOS 上做；不接受的话，要改名字或另给 Claude Code 生成一份 |

### 11.3 验证

在源码副本里运行（Linux arm64、Node 24.23.0、pnpm 10.34.9）：

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| `test:dev-setup` | 53 通过（K1 之后 44） | 新增 9 项：切换 checkout 时旧链接先备份再重链，移除只认所选 checkout；拒绝非 contribbot 目录；Claude Code 注册、保留其他字段、只删自己的条目；`CLAUDE_CONFIG_DIR`；拒绝远程条目和已启用插件、提示目录级条目；不属于本 checkout 的条目保留；第二个宿主写失败时第一个宿主回滚；两个宿主共用技能目录；命令行参数。Claude Code 测试都传空的环境变量，不会读到真实的 `CLAUDE_CONFIG_DIR` |
| `test:boundaries` | 14 通过 | — |
| `test:dev-exec-smoke`、`test:execution-smoke` | 通过 | — |
| 端到端：使用副本 + 两个宿主 | 通过 | 临时 HOME。在一个临时 git 仓库里用 `git worktree add --detach` 建副本（固定提交），`--checkout <副本> --host all`：setup 打印提交号和 clean，三个源码入口探测通过（MCP `initialize`、`contribbot-exec check --schema`、`contribbot-run --schema`）；`--check` 返回 0；然后 `--remove` |
| Claude Code 实际读取 | 通过 | Claude Code 2.1.300，同一个临时 HOME 下 `claude mcp get contribbot` 显示用户级条目「Connected」。这一步 Claude Code 往临时文件里写了账号字段（F8），测完已删除整个临时 HOME |

没有验证的：

- macOS 上的完成标准（用使用副本跑通 MCP、`contribbot-exec`、`contribbot-run`）。
- 在 Claude Code、Codex 的真实会话里能否发现链接进去的技能（F7、F9）。
- 没有跑完整的 `pnpm test`。K2 只改了 `scripts/`，相关的四组测试都跑了。

提交在分支 `package-boundary-k0-k2` 上，尚未合入 main，未推送。

## 12. K3 第一部分实施记录（2026-12-12，未提交）

和本地 API B1 一起做（API 设计 §15）。

### 12.1 迁了什么

| 迁入 core | 原位置（mcp 留转发） | 备注 |
| --- | --- | --- |
| `todo/store.ts`（`TodoStore`，除 `applyWorkflow`） | `storage/todo-store.ts` | mcp 的 `TodoStore` 是 core 的子类，只多 `applyWorkflow`。原 `private` 的 `save`、`assertNotPendingArchival`、`listForOccupancy`、`yamlPath`、`baseDir` 改为 `protected` 供子类用 |
| `todo/record-files.ts`、`todo/projection.ts` | `storage/record-files.ts`、`storage/todo-projection.ts` | — |
| `todo/issue-close-journal.ts` | `storage/issue-close-journal.ts` | 整个文件只有本地日志读写，没有远程调用 |
| `todo/remote-effects.ts` 加上 `RemoteEffects` 带锁写入和 `assertRemoteEffectsSettled` | `storage/remote-effects.ts` | K2 时只迁了格式和读取 |
| `storage/markdown.ts`（`markdownTable`） | `utils/format.ts` 转发 | 实现记录要用 |
| `todo/service.ts`、`todo/errors.ts`（新） | — | 应用服务：新建（本地部分）、笔记、改状态、取消、归档预览和确认 |

### 12.2 决定与发现

| # | 内容 | 处理 | 备注 |
| --- | --- | --- | --- |
| F10 | `applyWorkflow` 绑定工作区时，要在本机核对进程和目录身份（`workspace-occupancy` → `execution/processes.ts`、`candidate.ts`），这些在运行时用 `contribbot-platform`。core 对 platform 只允许类型引用 | `applyWorkflow` 和 `workspace-occupancy` 留在 mcp，用子类挂上 | 两边共用同一个 core 锁和存储，不影响并发安全。本地 API 不做受管执行的写操作，所以不需要它 |
| F11 | 测试替身：mcp 有两处测试用 `vi.spyOn(fsUtils, 'safeWriteFileSync')`。写入挪到 core 后，替身挂在 mcp 的转发模块上就拦不到，其中一处断言「没有写」会空过 | 两处改为指向 `contribbot-core/storage/files`（新增这个子路径导出） | 另一处是故障注入，如果没拦到会直接失败，跑过说明已拦到 |
| F12 | Todo 的 `lifecycle_revision` 只在重开和恢复时变，改状态不变 | API 改状态多要一个 `expected_status` | 见 API 设计 §15.2 |
| — | `TodoStore.prototype.applyWorkflow`、`RecordFiles.prototype.createTodoRecord` 上的测试替身 | 不用改 | 前者还在 mcp 子类上；后者转发的是同一个类 |

### 12.3 验证

见 API 设计 §15.4。mcp 全套在迁移后、改调应用服务后各跑一次，都是 1534 通过、只有已知 F3 失败；原有测试的断言没有改，只改了两处测试替身的导入。

### 12.4 还没做

| 项 | 备注 |
| --- | --- |
| `workspace-occupancy`、`issue-close-accounting`、`todo-pull-projection`、`repo-config` 的写入类 | F10 说明了前一个为什么留下；其余 B2 没用到，之后再迁 |
| 其他 Todo 工具的业务逻辑 | `todo_activate`、`todo_done`、`todo_delete`、`todo_claim`、`todo_progress` 还在工具函数里，没有改成应用服务 |
| mcp 内部的转发文件 | 调用方仍经转发文件引用 core，K3 收尾时统一改直接引用再删转发 |
| `CLAUDE.md` 结构说明（P7） | 等 K3 收尾 |

### 12.5 B2 补充（2026-12-12，未提交）

| 迁入 core / 新增 | 原位置 | 备注 |
| --- | --- | --- |
| `knowledge/review.ts`：应用、驳回、回滚知识提案，`PROVENANCE_MARKER`、`proposalSourceLabel` | `mcp/.../knowledge-evolution.ts` 里的同名逻辑 | 修了 F5：三步整体放进项目锁，记录状态失败时把知识文件改回去。mcp 工具只剩格式化 |
| `storage/errors.ts`：`ConflictError`、`NotFoundError` | — | `TodoConflictError`、`TodoNotFoundError` 改为它们的子类；app server 按基类映射 409 / 404 |
| `UpstreamStore.decideDailyCommit` | — | 按来源摘要决定单条 daily commit，带看到的动作做冲突检查 |

验证见 API 设计 §16.4。

## 13. K3 收尾记录（2026-12-12，未提交）

### 13.1 做了什么

| 改动 | 范围 | 备注 |
| --- | --- | --- |
| 删掉 mcp 里只转发 core 的文件 | 19 个：`storage/` 下 upstream、patrol、知识提案、同步记录、Todo 锁、记录文件、投影、关 issue 日志、远程副作用；`execution/workflow`、`execution/contracts`；`consult/` 下 packet、contracts、files、store；`utils/` 下 fs、repository-ref、todo-ref、frontmatter | 用脚本把 156 个文件里的 272 处导入（含下一行两个迁走模块的调用方）改成直接引用 core 的子路径（`utils/fs` 按名字拆到 `storage/paths` 和 `storage/files`） |
| 再迁两个模块进 core | `todo/issue-close-accounting.ts`（关 issue 的记账）；`todo/pulls.ts` 加上 `todoPulls`、`linkTodoPull`、`formatTodoPullLinks` | 都只依赖 core。新增子路径导出 `./todo/issue-close-accounting` |
| 三个工具改调应用服务 | `todo_delete` → `deleteLocalTodo`；`todo_done`（非受管）→ `completeLocalTodo`；`todo_restore` → `restoreTodo` | 错误文字不变；找不到改抛 `TodoNotFoundError`（仍是 `Error`，消息相同）。core 加 1 个测试 |
| 守住不再出现转发文件 | `mcp/src/core/consult/composition.test.ts` | 新测试：mcp 里不能有「只转发 contribbot-core」的模块。原来三条「转发出来的和 core 是同一个对象」的断言随转发文件一起删掉，留下 Todo 读取和枚举两条 |
| `CLAUDE.md`（P7） | 项目结构、开发命令、数据目录 | 改成现在的七个包、依赖方向和 `~/.contribbot/projects/v1/{digest}/` 布局；工具清单没动 |

### 13.2 留在 mcp 的，和原因

| 项 | 原因 | 备注 |
| --- | --- | --- |
| `TodoStore` 子类（`applyWorkflow`）、`workspace-occupancy` | F10：要在本机核对进程和目录身份，运行时依赖 platform | 和 core 共用同一把锁、同一份存储 |
| `todo_claim`、`issue_close`、`todo_activate` 里的本地写入 | 和 GitHub 调用交织（先评论再记录、关 issue 的回执与读回），属于 linkage 层 | 本地 API 不做这些 |
| `knowledge_write` | Knowledge 冻结，工具组隐藏 | 解冻时再挪 |
| `repo-config.ts` 的 `RepoConfig` 写入、`bounty-store` | 只有 mcp 用 | 需要时再迁 |
| 和自有代码同在一个文件里的少量再导出 | `enums.ts`、`storage/repo-config.ts`、`storage/todo-store.ts`、`utils/config.ts`、`utils/format.ts` | 文件本身有 mcp 自己的代码，不是转发文件；守护测试不拦它们 |

### 13.3 验证

全量回归（2026-12-12，Linux 临时副本）：typecheck 通过；包边界 13、dev-setup 53、platform 2、agent-runtime 20、core 58、app-server 42、runner 16 + 13 全部通过；mcp 1534 通过、只有已知 F3 失败；Python 132 通过。中间检查：删转发文件后 mcp 1534 通过、只有已知 F3 失败（新守护测试第一次运行找出 `todo-ref`、`frontmatter` 两个漏网的转发文件，一并删掉）；迁两个模块后同样只有 F3。

### 13.4 修掉 F3（2026-12-12，未提交）

已知失败 F3（mcp `upstream-sync-check`「does not read a linked sync history file」）修掉了：不是代码缺陷，是测试过时。同步记录早已改存 `sync/releases/v1/<来源摘要>/<键>.md`，顶层旧的 `sync/*.md` 只计数、从不打开；测试还把符号链接放在旧位置并期待报错。改为两处都测：旧位置的链接只计数、内容不泄露；新位置的链接被拒绝。
另外第一次把 `test:data-reset` 纳入回归，发现 1 个原有失败：子进程测试期待 TAP 输出，Node 23 起默认报告器不论是否管道都是 spec。改为显式 `--test-reporter=tap`。

全量回归：typecheck 通过；包边界 13、dev-setup 53、data-reset 12、platform 2、agent-runtime 20、core 58、app-server 42、mcp 1535（3 跳过）、runner 16 + 13 全部通过，**没有失败**；Python 132 通过。
