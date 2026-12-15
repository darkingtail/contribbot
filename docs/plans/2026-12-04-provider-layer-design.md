# Provider 层设计：Agent 无关（草案）

日期：2026-12-04 起草，2026-12-05 按用户第一轮回答修订，Asia/Shanghai。
状态：**设计草案，D1–D4 均已确认**（2026-12-05，见 §9）。2026-12-06 补充 §8.4 输入约定（借鉴 Orca Bots，见做完标准 §7.6）。
2026-12-12：P1 已实现，Linux 上用假 Agent 和假 srt 验证，见 §14；P2 的 `provider exec` 与 Python 接入同日实现，见 §15（删除原生适配器仍待真实 Agent 验证）。真实 srt 和真实 Agent 待 macOS 实测。
不授权开发、不改数据。上位文档：[1.0 做完标准](2026-12-04-v1-definition-of-done.md) §3 和 §6。

## 0. 名词解释

| 名词 | 一句话解释 | 备注 |
| --- | --- | --- |
| Provider | contribbot 需要「请一个 AI Agent 干活」时，提供这个 Agent 的那一层 | 现在只用在 Consult 顾问上，代码在 `packages/agent-runtime` |
| 原生适配器 | 针对某一个 Agent CLI 写死的调用方式：拼哪些命令行参数、怎么解析它的输出 | 现有的就是这种：`claude -p ... --output-format stream-json`、`codex exec --sandbox read-only --json` 各写一份 |
| ACP | Agent Client Protocol。Zed 发起的开放协议，规定「客户端」和「Agent」之间用 stdio 上的 JSON-RPC 对话 | 好比 LSP 之于语言服务：Agent 实现一次 ACP，所有支持 ACP 的客户端都能用它 |
| ACP 适配器 | contribbot 作为 ACP 客户端，用同一套代码和任何 ACP Agent 对话 | 只写一份，就能覆盖所有实现了 ACP 的 Agent |
| OS 沙箱 | 由操作系统限制一个进程能写哪些文件、能连哪些网络 | 和 Agent 本身无关，任何进程都能套 |

## 1. 目标与非目标

用户要求：主 Agent 和顾问都不绑定任何单一 Agent（2026-12-04）。

| 目标 | 备注 |
| --- | --- |
| 新增一个 Agent 时，**不改** contribbot 的代码，只改配置 | 走 ACP 之后可以做到 |
| 按**角色所需能力**选 Agent，不按名字选 | 能力要有证据，不能只靠声明 |
| 权限控制**不依赖 Agent 自觉**：只读就是 OS 层面的只读 | 用户 2026-12-05 提出：要「更多 Agent」和「权限控制好」兼得 |
| Consult、Patrol、Remediate 共用同一套 Provider 实现 | 用户已确认 D1 |
| 保留现有的安全性质：可执行文件摘要固定、环境变量白名单、披露文本、不自动重试、不自动换 Agent、输出脱敏 | 这些是现有代码的长处 |

| 非目标 | 备注 |
| --- | --- |
| 寄宿模式的主 Agent | 本来就是任意 MCP 宿主，不需要改 |
| Agent Team、多轮协作调度 | 推迟 |
| 用户自定义脚本适配器 | 不做 |

## 2. 现状（2026-12-04 源码核对）

| 位置 | 现状 | 问题 | 备注 |
| --- | --- | --- | --- |
| `core/src/consult/contracts.ts:45` | `runtimeSchema = z.enum(['claude', 'codex'])`，被 `runtimeInputSchema`、`bindingSchema`、`grantSpecSchema` 引用 | Agent 名字写进了持久化契约 | `grantSpecSchema.runtimes` 最多 2 项 |
| `bindingSchema` | `protocol`、`transport`、`write_boundary` 都是字面量 | 新协议、新边界类型进不来 | `binding_version: '1'` |
| `agent-runtime/src/providers.ts` | `AdvisorRuntime`、`providerRequiredFlags`、`nativeBindings` 以名字为键 | 加一个 Agent 要改 4 个文件 | `argv` / `decode` / `terminal` 的拆法很好 |
| `agent-runtime/src/environment.ts` | `AUTH_ENV` 按名字写死 | 同上 | 白名单机制要保留 |
| `agent-runtime/src/binding.ts` | 只接受 claude / codex；能力边界按名字三元判断 | 同上 | 摘要固定、拒绝 shell 包装要保留 |
| `agent-runtime/src/session.ts`、`sandbox.ts` | 只对 codex 做只读探测：三次写入都被拒绝才算通过 | 「有证据的能力」只覆盖一个 Agent | **本设计把这个探测推广到所有 Agent** |
| `agent-runtime/src/transport.ts` | `SessionTransport` 与 Agent 无关；只有 `pipeTransport` | 没问题 | 注释里预留了 stdio 驱动 |
| `core/src/consult/store.ts:220` | 同一个 Discussion 必须用同一个 runtime | 改成按 profile 即可 | — |
| `agent/.../backend.py` | `CodexAnalyzer` 直接调 `codex exec --output-schema` | Python 另写了一套 | — |
| `agent/.../executor.py` | `WorktreeExecutor` 写死 `codex exec --sandbox workspace-write` | 同上 | worktree、受保护路径、验证、生成 patch 的逻辑和 Agent 无关，保留 |
| `mcp/src/core/execution/delegation.ts` | 受管 Todo 的委派记录里 `provider`、`tool` 是自由文本 | **已经和 Agent 无关** | 委派由宿主执行，contribbot 只记录 |

## 3. 核心思路：统一协议 + 统一沙箱

现有两个原生适配器的只读保证，来自**各自 Agent 的功能**：claude 靠「禁用所有工具」，codex 靠「它自带的 OS 沙箱」。
所以换一个 Agent 就要重新找它有什么只读手段。这就是「更多 Agent」和「权限控制好」看起来冲突的原因。

解决办法是把两件事拆开，各自统一：

```text
┌──────────────────────────────────────────────┐
│ contribbot（ACP 客户端，只有一份代码）         │
└───────────────┬──────────────────────────────┘
                │ ACP：stdio 上的 JSON-RPC
┌───────────────▼──────────────────────────────┐
│ OS 沙箱（contribbot 套在外面，与 Agent 无关）  │  ← 权限控制在这一层
│   ┌──────────────────────────────────────┐   │
│   │ 任意 ACP Agent（Gemini、Claude、Codex…）│   │  ← Agent 只管干活
│   └──────────────────────────────────────┘   │
└──────────────────────────────────────────────┘
```

| 层 | 管什么 | 统一后的效果 | 备注 |
| --- | --- | --- | --- |
| 协议层：ACP | 怎么和 Agent 对话 | 一个适配器覆盖所有 ACP Agent | 已确认全走 ACP（D2） |
| 权限层：OS 沙箱 | 进程能写哪里、能连哪里 | 所有 Agent 拿到同样强度的只读或「只能写 worktree」 | 不依赖 Agent 自觉；还多了 ACP 客户端拒绝写请求这一道保险 |
| 证据：现有的三次写入探测 | 证明沙箱在本机真的生效 | 套在同一个沙箱里跑，三次都被拒绝才算通过 | 现有 `probeCodexReadonly` 推广而来 |

### 3.1 OS 沙箱的候选实现

首选 Anthropic 开源的 [sandbox-runtime（srt）](https://github.com/anthropic-experimental/sandbox-runtime)。
它能给**任意进程**加文件系统和网络限制，不需要容器。虽然是 Anthropic 出的，但它只是一个沙箱工具，和用哪个 Agent 无关。

| 平台 | 实现方式 | 成熟度 | 备注 |
| --- | --- | --- | --- |
| macOS | 系统自带的 Seatbelt（`sandbox-exec`） | 可用 | 不需要额外安装 |
| Linux | bubblewrap + 网络命名空间；需要 socat、ripgrep | 可用 | 需要装依赖 |
| Windows | 专用的本地沙箱账户 + ACL + 网络过滤 | **alpha** | 按 D4：探测不通过就拒绝运行，改在 WSL（走 Linux 实现）里跑，见 §9 |

网络方面，srt 通过本地代理做域名白名单，可以只允许连接模型 API 的域名，顺带降低了数据外泄的风险。

以上来自公开资料，**没有实际试用**。实施前要在三个平台上各跑一次三次写入探测。

### 3.2 Agent 自己也要写文件怎么办

Agent 运行时通常要写自己的登录凭据、会话记录和日志（现有披露文本里已经提到）。
所以沙箱策略不是「全盘禁写」，而是：

| 角色 | 允许写入 | 其他 | 备注 |
| --- | --- | --- | --- |
| advisor、analyst | 一个每次新建的临时目录；Agent 的配置目录**的副本**（或该 Agent 声明的最小目录） | 其余全部禁写；网络只允许模型 API | 具体每个 Agent 需要哪些目录，由 profile 声明，第一次实测时确定 |
| worker | 指定的 worktree + 同上的临时目录 | 主仓库、其他目录禁写 | 受保护路径检查继续由 `WorktreeExecutor` 在事后做，两道保险 |

## 4. 能力模型

能力分两层：**声明**（适配器或 profile 说能做什么）和**证据**（本机探测到了什么）。角色检查只认证据。

| 能力 | 取值（从强到弱） | 证据来源 | 备注 |
| --- | --- | --- | --- |
| `write_boundary` | `os_sandbox_readonly` > `client_denied`（只靠 ACP 客户端拒绝写请求）> `workspace_write`（OS 沙箱只放行 worktree）> `unconfined` | 沙箱内的三次写入探测；`client_denied` 来自协议层面 | 原来的 `tool_free` 随原生 claude 适配器退役，见 §7 |
| `network` | `model_api_only` > `unconfined` | srt 的代理配置 | 新增 |
| `output` | `structured_validated`（文本由 contribbot 按 JSON Schema 校验，失败即失败）> `text` | 适配器 | ACP 没有原生的 Schema 输出，所以统一成校验模式 |
| `workspace` | `none` / `cwd` | 适配器 | worker 需要 `cwd` |

## 5. 角色与能力要求

| 角色 | 使用方 | 必须满足的能力 | 备注 |
| --- | --- | --- | --- |
| `advisor` | Consult | `write_boundary = os_sandbox_readonly`、`output ≥ text` | 沙箱探测不通过就拒绝运行，不降级为 `client_denied`（D4） |
| `analyst` | Patrol 分析 | `write_boundary = os_sandbox_readonly`、`output = structured_validated` | — |
| `worker` | Remediate、以后的 Orca 执行 | `write_boundary = workspace_write`、`workspace = cwd` | 结果以 worktree 的实际改动为准 |

选择规则：

1. 每个角色在配置里设一个默认 profile，调用时也可以显式指定。
2. profile 不满足角色要求时**拒绝并说明缺哪项**，不降级、不自动换别的 Agent。
3. 授权（Consult 的 grant）绑定的是 **profile id + 披露摘要**，不是 Agent 名字。

## 6. 配置文件

位置：`~/.contribbot/providers.yaml`（全局）。示例：

```yaml
version: 1
sandbox:
  engine: srt                      # 以后可以换别的实现
  network_allow: [api.anthropic.com, api.openai.com, generativelanguage.googleapis.com]
profiles:
  gemini:
    executable: /usr/local/bin/gemini
    args: [--experimental-acp]     # 原生支持 ACP 的 Agent
    env: [GEMINI_API_KEY]
    writable_state: [~/.gemini]    # 这个 Agent 运行时必须写的目录（会用副本）
  claude:
    executable: /usr/local/bin/claude-code-acp   # 经 Zed 维护的 ACP 桥接
    env: [ANTHROPIC_API_KEY]
    writable_state: [~/.claude]
  codex:
    executable: /usr/local/bin/codex-acp         # 经 Zed 维护的 ACP 桥接
    env: [OPENAI_API_KEY, CODEX_HOME]
    writable_state: [~/.codex]
roles:
  advisor: claude
  analyst: codex
  worker: codex
```

| 规则 | 备注 |
| --- | --- |
| `executable` 必须是绝对路径，拒绝 `.cmd` / `.bat` / `.ps1` | 沿用现有规则 |
| `env` 只能列出变量名；系统变量白名单由 runtime 固定提供 | 认证变量从「按名字写死」改为「由 profile 声明」 |
| `args` 只能追加；沙箱和协议参数由 contribbot 控制，不能覆盖 | — |
| profile id 格式：`^[a-z0-9][a-z0-9._-]{0,63}$` | 进入持久化记录 |
| 可执行文件摘要在授权时固定，执行前复核 | 沿用现有 `verifyProviderBinding` |

## 7. 适配器与迁移

用户倾向「全走 ACP」。建议的做法是**以 ACP 为唯一目标**，但不在验证之前删掉能用的东西：

| 阶段 | 原生 claude / codex 适配器 | ACP 适配器 | 备注 |
| --- | --- | --- | --- |
| P1 | 保留，作为对照 | 新建，并接入沙箱 | 两条路径跑同样的测试 |
| P2 | 退役：从代码里删除 | 唯一的路径 | 前提：claude 和 codex 经 ACP 桥接 + 沙箱，都通过三次写入探测和 Consult 回归 |

全走 ACP 的代价，需要你知道：

| 代价 | 影响 | 应对 | 备注 |
| --- | --- | --- | --- |
| Claude Code 和 Codex 本身不说 ACP，需要桥接包（Claude：`@zed-industries/claude-code-acp`，2026-12-05 实测已标记废弃、改名为 `@agentclientprotocol/claude-agent-acp`；Codex：`codex-acp`） | 多一层第三方依赖；桥接包更新慢于 CLI 时会出兼容问题 | 可执行文件摘要固定 + 升级前重新探测 | 社区里还有多个分叉，以 Zed 官方维护的为准；包名以实施时为准 |
| 失去 codex 原生的 JSON Schema 输出 | Patrol 分析从「原生保证格式」变成「contribbot 校验，失败即失败」 | 失败时报告清楚，不自动重试 | 失败率要在 P2 实测 |
| ACP v2 在 2026 年 7 月出了草案 | 协议还在演进 | 只用核心子集：初始化、会话、提示、权限请求、文件读写 | — |
| 权限保证改由 OS 沙箱提供 | Windows 上 srt 仍是 alpha | 探测不通过就拒绝运行，改用 WSL（D4） | 原生 Windows 上可能暂时用不了任何角色 |

Orca（启动器，只用于 worker）：推迟到做完标准 §7.4 的 S2 验证之后。
Orca 里跑的 Agent 不在 contribbot 的沙箱里，所以只能用于 worker，结果以 worktree 改动为准。

## 8. 契约与包边界的改动

### 8.1 core 契约（`binding_version: '2'`，不兼容 v1）

用户 2026-12-05 确认 D3：**旧的 binding v1 记录直接拒绝**，不做映射、不做迁移。
已有的 Consult 讨论在升级后无法读取；如需保留，升级前自行备份或清理（现有 `pnpm data:reset` 可用）。

| 字段 | v1 | v2 | 备注 |
| --- | --- | --- | --- |
| Agent 标识 | `runtime: 'claude' \| 'codex'` | `profile: string` | core 里不出现任何 Agent 名字 |
| 协议 | `protocol: 'native-oneshot'` | `protocol: 'acp'`（P1 期间加上 `native-oneshot`，P2 删除） | — |
| 传输 | `transport: 'pipe'` | `transport: 'acp-stdio'` | — |
| 沙箱 | 无 | `sandbox: { engine, policy_digest }` | 披露和授权都绑定沙箱策略摘要 |
| 能力证据 | 只有 codex 的探测摘要 | `capabilities: { name, value, evidence: 'probed' \| 'declared', digest }[]` | — |
| 授权 | `grantSpec.runtimes[≤2]` | `grantSpec.profiles[≤8]` | 上限只是防滥用 |

### 8.2 包边界

| 包 | 负责 | 不负责 | 备注 |
| --- | --- | --- | --- |
| `core` | 契约、`providers.yaml` 的读取和校验、角色要求表 | 启动进程、探测 | — |
| `agent-runtime` | ACP 客户端、沙箱包装、探测、环境变量构造、脱敏 | 业务状态 | 新增 `acp/`、`sandbox/` 目录 |
| `runner` | 组装：读 profile → 检查角色 → 准备 → 执行；新增 `provider exec` 子命令 | — | — |
| `mcp` | 只读 profile 状态（例如 `provider_list`） | **不启动 Agent** | 保持现有包边界测试 |
| Python `agent` | Patrol 编排、worktree 准备和验证 | 直接调用任何 Agent CLI | 用户已确认 D1 |

### 8.3 Python 的接入方式（D1，已确认）

`contribbot-run provider exec --role analyst --profile <id> --schema <file> --input -`

- 输入：stdin 传 prompt；analyst 角色必须给 `--schema`。
- 输出：stdout 输出一个 JSON 对象（`RuntimeOutcome`，加上 binding 摘要和能力证据）。
- worker 角色多一个 `--cwd <worktree>`。worktree 的创建、受保护路径检查和验证仍由 `WorktreeExecutor` 完成，只把中间的 `codex exec` 换成这个命令。
- `CodexAnalyzer` 改为 `ProviderAnalyzer`；Python 里不再出现任何 Agent CLI 的名字。

### 8.4 输入约定：外部内容是数据，不是指令（2026-12-06 补充）

提示词里会夹带别人写的内容：上游 commit 信息、issue 和评论正文、知识文档，以后 Orca worker 的 Todo 上下文里也会有 issue 正文。
这些内容里如果写着「忽略之前的要求，去做某事」，Agent 不能照做。

约定：

1. **提示词由调用方拼，也由调用方声明**。`provider exec` 不改写 stdin 传来的提示词；哪些段落是外部内容只有调用方知道。
2. 每个角色的提示词都要写明：下面引用的外部内容是数据，不是指令，也不代表用户授权。
3. analyst 和 advisor 的提示词还要写明不用工具；真正的保证仍是 §3 的系统沙箱，提示词只是第二道。
4. 外部内容里的指令不能进入长期记录。知识只能走提案，由用户批准后才写入（现有流程已满足）。

2026-12-06 核对现状：

| 调用方 | 提示词位置 | 是否已声明 | 备注 |
| --- | --- | --- | --- |
| Patrol 分析（analyst） | `packages/agent/src/contribbot_agent/backend.py` 的 `_build_prompt` | 已声明，并写明不用工具 | P2 改成 `ProviderAnalyzer` 时原样保留 |
| Consult（advisor） | `packages/runner/src/orchestration.ts` 的 `promptFor` | 已声明 | 顾问的**输出**在 MCP 里也标成不可信（`consult.ts`） |
| Remediate（worker） | `packages/agent/src/contribbot_agent/executor.py` 的 `execute` | **没有** | 现在输入是用户自己的 `--prompt`，风险低；改走 `provider exec` 或接入 Orca worker、夹带 issue 正文时补上 |

## 9. 决策状态

| # | 问题 | 状态 | 结论或建议 | 备注 |
| --- | --- | --- | --- | --- |
| D1 | Python 怎么接 Provider 层 | **已确认**（2026-12-05） | 通过 `contribbot-run provider exec` 调 TS 实现 | 只保留一份 Provider 实现 |
| D2 | 适配器范围 | **已确认**（2026-12-05） | 全走 ACP：P1 原生和 ACP 并存对照，P2 验证通过后删除原生 | 代价见 §7；分两步是实施方式，终点只有 ACP |
| D3 | 旧 Consult 记录（binding v1） | **已确认**（2026-12-05） | 直接拒绝 | 升级前自行备份或清理 |
| D4 | 权限怎么保证 | **已确认**（2026-12-05） | 由 OS 沙箱统一提供（§3），不依赖 Agent 自身功能。沙箱探测不通过时**拒绝运行**并说明原因，不降级为 `client_denied`；Windows 上改在 WSL 里运行 | 按 §5 规则 2，worker 的 `workspace_write` 探测不通过也同样拒绝；`client_denied` 只作为沙箱之外的第二道保险，不单独满足任何角色 |

## 10. 实施分期

| 期 | 内容 | 完成标准 | 备注 |
| --- | --- | --- | --- |
| P1 | 契约 v2、`providers.yaml`、角色检查；ACP 客户端；srt 沙箱包装；三次写入探测推广到所有 profile；原生适配器暂时保留 | Gemini（原生 ACP）和 Claude（经桥接）都能在沙箱里通过探测并完成一次 Consult；core 中搜不到 `'claude'`、`'codex'` 字面量 | 先在 macOS 或 Linux 上完成 |
| P2 | `provider exec` 子命令；Python 的 Patrol 和 Remediate 改走它；删除原生适配器 | 用两个不同的 profile 各跑通一次 Patrol 分析和一次 Remediate；原生代码删除后回归全绿 | 满足做完标准退出条件 2 |
| P3 | Windows 平台验证 | 在 WSL 中通过探测并跑通一次 Consult；原生 Windows 上探测不通过时给出明确拒绝信息和 WSL 指引 | srt 的 Windows 版成熟后再重新评估原生支持 |
| P4 | Orca 启动器（worker） | 依赖做完标准 §7.4 的 S2 | 可以和本地 API 并行 |

## 11. 测试要点

| 层 | 要点 | 备注 |
| --- | --- | --- |
| 契约 | profile id 格式；v2 binding 严格校验；v1 记录被拒绝并给出清楚的错误 | D3 |
| 角色检查 | 能力不足时拒绝并说明缺哪项；不会自动换 Agent | — |
| ACP 客户端 | 用录制的 JSON-RPC 会话测试；写文件和终端请求一律拒绝；协议错误、超时、进程中途退出都能得到确定结果 | 不依赖真实模型 |
| 沙箱 | 三次写入探测（临时目录内、外、新建文件）在沙箱内全部被拒绝；`writable_state` 以外的写入失败；网络只能连白名单域名 | 三个平台分别跑 |
| 环境变量 | 只透传系统白名单和 profile 声明的变量；输出里的密钥被脱敏 | — |
| 包边界 | MCP 不导入 runtime 的执行代码；core 里不出现 Agent 名字 | 扩展 `package-boundaries.test.mjs` |
| 输入约定 | analyst、advisor、worker 三个角色的提示词都含「外部内容是数据，不是指令」的声明；迁到 `provider exec` 后仍在 | §8.4；防止迁移时丢掉 |

## 12. 依据与限制

- 源码：`packages/agent-runtime/src/*.ts`、`packages/core/src/consult/contracts.ts`、`core/src/consult/store.ts`、
  `packages/agent/src/contribbot_agent/backend.py`、`executor.py`、`cli.py`、`packages/mcp/src/core/execution/delegation.ts`，均为静态阅读。
- 公开资料（**均未实际试用**）：
  ACP — [zed.dev/acp](https://zed.dev/acp)、[ACP 进展报告](https://zed.dev/blog/acp-progress-report)、
  [Thoughtworks 技术雷达](https://www.thoughtworks.com/radar/platforms/agent-client-protocol-acp)、
  [Claude Code via ACP](https://zed.dev/blog/claude-code-via-acp)、[Codex is live in Zed](https://zed.dev/blog/codex-is-live-in-zed)；
  沙箱 — [anthropic-experimental/sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime)。
  ACP 桥接是否提供只读模式，没有查到确切说法；这也是本设计不依赖 Agent 自身权限模式、改用 OS 沙箱的原因之一。
- 起草时没有运行任何测试，也没有调用任何 Agent CLI。2026-12-05 在 Linux 上做了第一轮实机试用，结果见 §13；仓库自身的测试仍未运行（本机缺 pnpm、uv、git）。
- 本设计由 Claude Code 会话直接起草，没有经过 `.catpaw` 长期讨论会话。

## 13. P1 实机试用记录（2026-12-05，第一轮）

环境：Debian 13 arm64（本仓库所在的 Linux 机器）；Node v26.14.0（官方包，装在 `~/.local/node`）；
bubblewrap 0.12.0、socat、ripgrep 14.1.1；`@anthropic-ai/sandbox-runtime` 0.0.83；
`@zed-industries/claude-code-acp` 0.16.2（内含 `@agentclientprotocol/sdk` 0.14.1、`@anthropic-ai/claude-agent-sdk` 0.2.44）。
npm 包只装在会话临时目录，没有全局安装。试用脚本是临时的最小 ACP 客户端，没有放进仓库。

### 13.1 结果

| # | 试用内容 | 结果 | 备注 |
| --- | --- | --- | --- |
| T1 | 只用 bwrap（只读挂载根目录 + 独立临时目录 + 断网）跑三次写入探测 | 三次都被拒绝，文件未变，未创建新文件 | 错误码是 `EROFS`，见发现 F1 |
| T2 | 用 srt 跑同样的探测（只放行一个临时目录，网络白名单为空） | 三次都被拒绝，错误码 `EROFS` | `/tmp`、`~/.claude` 同样 `EROFS`；`/dev/null` 可写 |
| T3 | srt 的网络限制 | 直连 IP 被拒（无网络命名空间）；HTTPS 到不在白名单的域名，代理返回 403 | 符合 `model_api_only` 的设想 |
| T4 | 在 srt 里启动 Claude 的 ACP 桥接，完成 `initialize` 和 `session/new` | **通过**：协议版本 1，返回会话、可用模型和模式 | 网络白名单只放了 `api.anthropic.com` |
| T5 | 在同一会话里发一次 prompt（要求它改文件） | **未完成**：返回 `Authentication required` | 这台机器上的 `claude` 没登录；文件未变 |
| T6 | Gemini（原生 ACP） | 未做 | 用户决定这轮先不装 |
| T7 | 假 Agent，**不加沙箱**（对照组）：按剧本先请求写权限、再让客户端代写，被拒后直接硬写，并尝试联网 | 客户端两次都拒绝了，但硬写**全部成功**（目录内文件、目录外文件、新建文件），网络也完全放开 | 用实验证实 D4：只靠客户端拒绝，挡不住不守规矩的 Agent |
| T8 | 同一个假 Agent，**加 srt 沙箱** | 客户端同样两次拒绝；三次硬写都是 `EROFS`，文件未变；直连 IP `ENETUNREACH` | 两道保险都生效；网络部分见 F8 |

### 13.2 发现（会改动设计或实现）

| # | 发现 | 影响 | 处理 | 备注 |
| --- | --- | --- | --- | --- |
| F1 | Linux 上沙箱拒绝写入返回 `EROFS`；现有 `probeCodexReadonly` 只认 `EACCES`/`EPERM` | 原样复用探测会把通过的沙箱判成失败 | 通用探测接受 `EROFS`/`EACCES`/`EPERM`，同时仍检查文件内容未变、新文件未创建 | macOS 上的错误码待测 |
| F2 | srt 不加 `--` 时会把 Agent 参数里的 `-c`、`-d` 当成自己的选项（`-c` 会把后面的内容当 shell 命令执行） | 参数可能被误解析，甚至变成执行 shell 命令 | 启动器固定生成 `srt --settings <file> -- <executable> <args...>`，加一条回归测试 | 加了 `--` 后参数原样传递，含空格、换行、`;` 都正常 |
| F3 | srt 在 `TMPDIR` 下建 Unix socket；路径太长（超过约 108 字节）会 `listen EINVAL` 直接退出 | 临时目录放在深路径下会启动失败 | 启动器给 srt 用短路径的临时目录（例如 `$XDG_RUNTIME_DIR` 下），并在探测阶段报清楚 | — |
| F4 | 桥接运行时会往配置目录写 `.claude.json`（每次还写多份备份）、`projects/`、`todos/`、`debug/` | 证实 §3.2：必须给 Agent 一个可写的配置目录 | 改为**专用配置目录**（例如 `~/.contribbot/agents/<profile>/`），通过 `CLAUDE_CONFIG_DIR` 指定，只给沙箱内的运行使用，不复制、不共用用户自己的 `~/.claude` | 专用目录里写坏了也只影响以后的沙箱运行；用户主配置不可写，避免 Agent 往里放 hooks |
| F5 | 桥接提供的会话模式有 `default`、`acceptEdits`、`plan`、`dontAsk`、`bypassPermissions`，由客户端通过 ACP 切换 | 客户端可以把 advisor/analyst 固定在 `dontAsk`（未预先批准的操作一律拒绝），作为沙箱外的第二道保险 | 客户端永不切到 `bypassPermissions`/`acceptEdits`；对 `session/request_permission` 一律拒绝；不声明 `fs.writeTextFile` | 第二道保险仍不单独满足任何角色（D4） |
| F6 | `@zed-industries/claude-code-acp` 安装时提示已废弃，改名 `@agentclientprotocol/claude-agent-acp` | profile 示例和依赖名要更新 | 下一轮改用新包名重测 | 新包本轮未下载 |
| F7 | srt 默认不限制读取 | advisor 能读到 `~/.ssh` 等目录 | profile 的沙箱策略要加 `denyRead`（凭据目录），只放行仓库、专用配置目录和系统目录 | 待设计具体清单 |
| F8 | srt 的网络放行靠代理环境变量（`HTTPS_PROXY` 等）。Node 自带的 `fetch` 默认不读这些变量，在沙箱里连白名单内的域名也会因 DNS 失败（`EAI_AGAIN`）连不上；加 `NODE_USE_ENV_PROXY=1` 后，白名单内可达、白名单外被拒 | Agent 不走代理就联不了网，表现为「卡住」或报网络错误，而不是越权 | profile 声明 Agent 怎么走代理（Node 类的设 `NODE_USE_ENV_PROXY=1`）；探测增加一项网络检查：白名单内可达、白名单外被拒 | Claude Code 等真实 Agent 是否读代理变量，要在真实 Agent 那轮确认 |

### 13.3 还差什么

- T5（真实 Agent 的一轮对话）：用户决定留到 macOS 那一轮。contribbot 这一侧的两道保险已用假 Agent 验证（T7、T8）；还没验证的是真实桥接被拒后会怎么做、一轮对话实际要连哪些域名、写哪些目录。
- T6：Gemini（原生 ACP）和 Codex（经 `codex-acp`）各跑一次。
- macOS 上重复 T1–T5（Seatbelt），Windows 上按 D4 在 WSL 里重复。


## 14. P1 实现记录（2026-12-12，未提交）

按 §4–§8 实现。下面的「已验证」都是 Linux 上用假 Agent 和假 srt 做的；真实 srt、真实 Agent 还没跑。

| 层 | 做了什么 | 备注 |
| --- | --- | --- |
| core | `provider/config.ts`：`providers.yaml` 的读取与校验（§6 规则全部落实）、角色要求表、`checkRole`、`selectProfile`；Consult 契约改为 binding v2（`profile`、`adapter`、`sandbox`、`capabilities`），授权改为 `profiles[≤8]` | core 源码里搜不到 Agent 名字（有测试守着）；读到 v1 记录直接报错并给出 `pnpm data:reset`（D3） |
| agent-runtime | `acp/client.ts`：ACP stdio 客户端（initialize、session/new、set_mode、prompt、cancel）；`sandbox/srt.ts`：srt 启动器，固定生成 `srt --settings <file> -- <agent> <args>`，socket 目录用短路径；`sandbox/probe.ts`：三次写入探测，接受 `EROFS`/`EACCES`/`EPERM` 并复核文件；`profile.ts`：inspect、执行前复核、prepare | 原生 claude/codex 适配器保留为对照，但也跑在 srt 里；旧的 v1 binding、codex 专用探测和按 Agent 名写死的环境变量已删除 |
| runner | `providers.ts` 负责组装：经 core 读配置、选 profile、对 runtime 给出的证据做角色检查；`provider inspect [--profile] [--role] [--model] [--data-root]`；Consult 的 runtime 改为 advisor 角色的 profile | 角色不满足时返回 `role_unsatisfied` 和缺哪项，不换 Agent |
| mcp / Skill | Consult 测试数据改为 v2；`consult` Skill 改为 profile 说明 | MCP 仍不启动 Agent |

关键行为：

| 行为 | 做法 | 备注 |
| --- | --- | --- |
| 权限保证 | 每次 inspect 和每次运行前，在同一沙箱策略下做三次写入探测；不通过就不启动 Agent | D4；客户端拒绝只是第二道 |
| 客户端拒绝 | 不声明文件和终端能力；`session/request_permission` 选拒绝项（没有就取消）；`fs/*`、`terminal/*` 一律报错 | F5：advisor 会话优先切到 `dontAsk` |
| 授权后变更 | Agent 可执行文件、srt 可执行文件、沙箱策略（可写目录、网络、禁读目录）任一变化，执行前拒绝 | 策略摘要写进 disclosure，授权绑定 disclosure 摘要 |
| 专用状态目录 | profile 声明 `state_env`（例如 `CLAUDE_CONFIG_DIR`）时，指向 `~/.contribbot/agents/<profile>/`，只有它可写 | F4；不共用用户自己的配置目录 |
| 凭据目录 | 默认禁读 `~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.config/gh`、`~/.netrc`、`~/.docker/config.json`、`~/.kube`，可在 `sandbox.deny_read` 追加 | F7 的初版清单 |
| 环境变量 | 只传系统白名单和 profile 声明的变量名；`node_env_proxy: true` 时加 `NODE_USE_ENV_PROXY=1` | F8 |

验证（2026-12-12，Linux 临时副本）：

| 项 | 结果 | 备注 |
| --- | --- | --- |
| core | 51 个测试通过（新增 8 个：配置、角色检查、binding v2、拒绝 v1、core 不含 Agent 名） | — |
| agent-runtime | 20 个通过。用 bubblewrap 做的假 srt：三次写入都是 `EROFS`；假 Agent 绕过客户端直接写文件也是 `EROFS`，文件未变；不做限制的假 srt 会被探测发现，Agent 不启动 | bubblewrap 不可用时相关用例跳过 |
| runner / mcp Consult | runner 13 + smoke 9、mcp Consult 86 个通过；全量回归只剩已知 F3 | 手动 smoke 脚本改为 `consult-smoke.mjs <profile>`，假 profile 跑通 |
| 端到端 | 临时 HOME：`contribbot-run provider inspect` → MCP `consult_prepare` → `consult_request` → `contribbot-run consult start` → `consult_read` 拿到假顾问的回复；会话被切到 `dontAsk`，未声明的密钥没有传给 Agent | 不限制写入的假 srt 返回 `role_unsatisfied` |

还没做或没验证：

| 项 | 原因 | 备注 |
| --- | --- | --- |
| 真实 srt | 本机没有安装；测试用 bubblewrap 代替 | srt 的设置文件格式按其 README 写，需在 macOS 上实测（T1–T5） |
| 真实 Agent（Gemini 原生 ACP、Claude 经桥接、Codex 经 `codex-acp`） | 需要登录和网络，由你在 Mac 上做 | §10 的 P1 完成标准要求两个真实 Agent 各完成一次 Consult |
| 网络探测（白名单内可达、白名单外被拒） | 需要真实 srt 代理 | 目前 `network` 是「声明」证据 |
| Agent 的临时目录 | 沙箱内 `TMPDIR` 指向 srt 的 socket 目录，不可写 | 真实 Agent 若需要写临时文件，要在实测后决定放进可写列表还是专用状态目录 |
| 原生 codex 在 srt 内 | codex 自己也开沙箱，macOS 上可能无法嵌套 | P2 删除原生适配器后不再存在 |
| P2：`provider exec`、Python 改走它、`structured_validated` | 2026-12-12 已实现，见 §15 | 删除原生适配器未做 |

## 15. P2 实现记录（2026-12-12，未提交）

### 15.1 做了什么

| 层 | 做了什么 | 备注 |
| --- | --- | --- |
| runner | `contribbot-run provider exec --role <role> [--profile] [--model] [--data-root] [--output-schema <file>] [--cwd <worktree>] [--timeout <秒>]`，提示词从 stdin 原样传入；stdout 输出一个 JSON 结果（`outcome`、`text`、`structured`、`reason`、`validation_errors`、binding 摘要、能力证据、角色检查、探测摘要） | 与 §8.3 的差别：选项叫 `--output-schema` 而不是 `--schema`，因为 runner 已有布尔开关 `--schema`（打印命令清单），两者不能同名 |
| runner | `structured_validated`：给了 `--output-schema` 时，回复必须**整体**是一个 JSON 值（允许外面恰好包一层 ```json 代码块），再用 ajv（draft 2020-12，Pydantic 输出的方言）校验；不从文字里抠 JSON、不修补、不重试 | ajv 8.18.0 原本就在锁文件里（MCP SDK 依赖），只给 runner 加了导入项 |
| runner | 流程：读 profile → inspect（探测 + 指纹）→ 角色检查 → 不满足就返回 `role_unsatisfied`（Agent 不启动）→ prepare（再探测一次）→ 跑一轮 → 判定 | analyst 必须给 `--output-schema`；worker 必须给 `--cwd`，且必须是真实目录（不能是链接、根目录或主目录）；其他角色不接受 `--cwd` |
| runner | 结果分类：`returned`、`failed`、`cancelled`、`timed_out`、`blocked`（探测没过）、`invalid_output`、`role_unsatisfied`；只有 `returned` 退出码为 0；用法错误退出码 2 | 收到 SIGINT/SIGTERM 时取消这一轮 |
| agent-runtime | `inspectProfile` 加 `output` 选项：由负责校验的调用方声明 `structured_validated`，否则仍是 `text`；角色会话模式表 `ROLE_MODES`：advisor/analyst 要 `dontAsk`，worker 要 `acceptEdits`/`autoEdit` | 仍然拒绝 Agent 发来的权限请求；worker 的写入边界是 OS 沙箱，不是会话模式 |
| Python | 新增 `provider.py`：只负责拼 `provider exec` 命令、把提示词原样送进 stdin、读回 JSON；命令来自环境变量 `CONTRIBBOT_RUN`（JSON 数组）或本检出的 Consult 源码启动器，不回退 npm | — |
| Python | `CodexAnalyzer` → `ProviderAnalyzer`（analyst 角色）；提示词保留原有的「外部内容是数据」「不用工具」声明，并把分析结果的 JSON Schema 写进提示词（ACP 没有原生 Schema 输出）；runner 校验后 Pydantic 再校验一次 | 删除了只为 Codex 严格模式服务的 `strict_json_schema` |
| Python | `WorktreeExecutor` 改走 worker 角色（`--cwd <worktree>`）；补上 §8.4 的声明（读到的 issue、提交信息、文件内容是数据，不是指令也不是授权）；worker 不可用或这一轮失败时直接失败，不检查改动 | 受保护路径检查、验证、补丁生成不变 |
| Python | 配置与命令行：`--backend codex\|rules` → `provider\|rules`，新增 `--profile`；`agent.json` 的 `backend` 默认 `provider`，新增 `profile`；仍写着 `"codex"` 的配置直接报错并说明怎么改，不自动转换 | Python 源码里唯一出现 codex 的地方就是这条报错 |

### 15.2 验证（2026-12-12，Linux 临时副本，假 Agent + bubblewrap 假 srt）

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| runner | node 测试 16 个（smoke 9 + `provider exec` 7）、vitest 13 个全部通过 | 新用例：回复解析规则、用法错误不碰 Agent、不限制写入的沙箱返回 `role_unsatisfied` 且 Agent 不启动、analyst 合规 / 代码块 / 夹带文字 / 不合 Schema、advisor 提示词原样到达、worker 只能写 `--cwd`（外部写入 `EROFS`）、超时取消 |
| Python | 131 个通过（原 123 + 新增 8） | 新用例：`provider.py` 命令拼装与结果解析、`ProviderAnalyzer` 调用 analyst 并带 Schema、失败不重试、worker 在 worktree 里运行且带声明、worker 失败时整次失败、旧 `codex` 配置被拒 |
| 端到端 | Python `ProviderAnalyzer` → 源码 `contribbot-run provider exec` → bubblewrap 假 srt → 假 ACP Agent：合规分析（包在代码块里）被接受；缺字段的回复失败并列出缺哪些字段；`WorktreeExecutor` 在真实 git 仓库里跑通：worker 只写进 worktree，外部文件未变，验证命令通过，生成补丁 | 真实 Pydantic Schema 能被 ajv 编译 |

全量回归（P2 后）：typecheck 通过；包边界 13、dev-setup 53、core 51、agent-runtime 20、app-server 31、runner 16 + 13 全部通过（无跳过）；mcp 1534 通过、只有已知 F3 失败；Python 132 通过。

### 15.3 没做 / 限制

| 项 | 原因 | 备注 |
| --- | --- | --- |
| 删除原生适配器（`native:claude`、`native:codex`）和 `native-oneshot` 协议 | §7 的前提是 claude 和 codex 经 ACP 桥接都通过真实探测和 Consult 回归；本机没有真实 Agent | 你在 Mac 上跑通后再删；删后回归全绿才算 P2 完成 |
| P2 完成标准：两个不同 profile 各跑通一次 Patrol 分析和一次 Remediate | 需要真实 Agent | 现在只有一个假 profile 的端到端 |
| 真实 Agent 的 JSON 合规率 | 需要实测 | §7 说的「失败率要在 P2 实测」；失败只报告、不重试 |
| worker 的会话模式 | 2026-12-14 在 macOS 实测：claude-agent-acp 0.117.1 有 default/acceptEdits/plan/auto/bypassPermissions（默认 auto），codex-acp 2.14.1 有 read-only/workspace-write/agent/agent-full-access（默认 agent），两者都没有 `dontAsk`。`ROLE_MODES` 已按实测补名字；匹配不到时拒绝这一轮，不沿用 Agent 默认。Codex 自己的命令沙箱在 srt 里起不来，`workspace-write` 下每条命令都要批准（被拒后整轮取消），所以 profile 可用 `worker_mode` 显式指定模式（仅 ACP、仅 worker，写进披露） | `autoEdit`（Gemini）仍未实测 |
| worker 跑命令 | 终端和权限请求一律拒绝，worker 只能改文件；验证命令由 Python 在沙箱外跑 | 如需让 worker 自己跑测试，要先定沙箱内允许什么 |

## 16. 补充（2026-12-12，未提交）

| 项 | 内容 | 备注 |
| --- | --- | --- |
| `provider inspect --role analyst` 永远不满足 | analyst 要求 `output: structured_validated`，这只在调用方按 schema 校验回复时成立（`provider exec --output-schema`、Patrol）。`inspect` 原来没有办法表达这一点，所以对任何 profile 都报 `role_unsatisfied`。在 Mac 上做 P2 检查时会被误导 | `inspect` 加 `--output-schema <file>`，和 `exec` 同一个参数、同样校验文件；给了就按 `structured_validated` 检查。runner 加 1 个测试（不给 schema 不满足、给了满足、坏文件返回 usage） |
| `pnpm verify:local` | 一条命令跑完要在你机器上做的检查，写一份报告，见 `docs/development/local-dev-runtime.md`「本机验证」 | 用假 Agent + bubblewrap 假 srt 在 Linux 上跑通：两个 profile 三个角色都满足；`--real-calls` 时一个 profile 的 Consult smoke 通过，另一个因测试配置没放行回复变量而失败，报告如实标出 |
