# Local Development Runtime

本页记录 contribbot 在本地开发状态下的调试方式。

## 目标

开发 contribbot 时，需要同时使用：

- 当前仓库源码中的 MCP Server；
- 当前仓库源码中的 Skills；
- 当前本地用户目录下的 contribbot 项目数据。

不要把已经发布到 npm 的 `contribbot-mcp@latest` 当作本地开发版本。

## 一键接入 Codex / Claude Code

首次在仓库根目录执行：

```bash
pnpm deps:install
pnpm dev:setup
```

`pnpm deps:install` 是启动前的一键依赖安装：先执行 `pnpm install`，再执行
`uv sync --project packages/agent --group dev`，安装 MCP/Web 和 Python Agent
（包含开发测试）的依赖。需要先安装 Node.js、pnpm、uv；Agent 要求 Python 3.11+。
此命令不启动服务、不修改 Codex 配置；依赖声明变更后可以再次执行。
只开发 Node 部分时仍可单独使用 `pnpm install`。

以后新增 Skill、切换开发仓库路径或修复开发配置时，再运行 `pnpm dev:setup`。
修改已有 Skill 或 MCP 源文件不需要重新复制，也不需要 build 或发布 npm。
新版 Todo 的本地执行助手也通过 todo Skill 链接提供，直接加载源码，不需要全局安装
`contribbot-exec` 或更新 PATH。调用方式见下方“本地执行助手”。

```bash
pnpm dev:setup --dry-run   # 只预览，不写配置、不建立链接
pnpm dev:check             # 检查配置/链接并实际探测源码执行入口；失败或需更新返回 1
pnpm test:dev-setup        # 隔离临时目录中的安装与恢复测试
```

### 宿主与使用副本（2026-12-06，包边界 K2）

```bash
pnpm dev:setup                                   # 默认只接入 Codex，行为与之前相同
pnpm dev:setup --host claude-code                # 只接入 Claude Code
pnpm dev:setup --host codex --host claude-code   # 同时接入；--host all 表示全部已知宿主
pnpm dev:setup --checkout ../contribbot-use      # MCP 与 Skills 指向另一个 checkout
```

| 参数 | 作用 | 备注 |
|------|------|------|
| `--host <id>` | 选择宿主，可重复；`all` 为全部 | 已知宿主：`codex`、`claude-code`。默认 `codex`。`--check`、`--remove` 要传与 setup 相同的值 |
| `--checkout <dir>` | 注册与链接指向该目录，而不是脚本所在仓库 | 目录必须是 contribbot 源码 checkout（根 `package.json` 的 name 为 `contribbot`），并已安装依赖 |

每个宿主是 `scripts/dev-hosts/` 下的一个模块，共用同一套事务：先按快照规划，
写前核对文件未被改动、备份、写后解析验证，任一宿主失败则全部回滚。
新增宿主只加一个模块，不改事务逻辑。

**使用副本**是固定在某个提交上的 git worktree，日常使用它，开发仍在主 checkout 进行，
改代码不会影响正在使用的 MCP 和 Skills。用户级注册只有一份，所以同一时间只有一个
checkout 生效；切换 checkout 时，旧链接按“旧副本”规则备份后再指向新目录。

```bash
git worktree add --detach ../contribbot-use main   # 在想使用的提交上建立副本
cd ../contribbot-use && pnpm install && cd -       # 副本自己的依赖；node_modules 不随 Git 传递
pnpm dev:setup --checkout ../contribbot-use --host all
pnpm dev:check --checkout ../contribbot-use --host all
```

setup 会打印 `Checkout: <commit>`，有未提交改动时提示无法据此复现；把这一行记到当天进度里，
出问题时就知道用的是哪个版本。升级副本：在副本中 `git checkout --detach <新提交>`、
`pnpm install`，再运行 `dev:check`（新提交增加了 Skill 时改为再运行 setup）；
MCP 进程需要重连或重启宿主。
切回开发 checkout：在开发 checkout 里运行不带 `--checkout` 的 `pnpm dev:setup`。

### Codex

`--host codex`（默认）管理本机 Codex 的 contribbot 开发配置：

- MCP：`$CODEX_HOME/config.toml`，未设置时为 `~/.codex/config.toml`。
  `contribbot` 改为当前 Node 的绝对路径 + 仓库内 `scripts/dev-mcp.mjs`，启用该服务。
  该入口在同一进程内注册 tsx、显式 tsconfig 和 workspace 源码解析，不回退旧 dist。
  保留原有 env、超时、其他 MCP 和模型等配置值。
- 仓库覆盖：如果本 contribbot 仓库的 `.codex/config.toml` 已定义 `contribbot`，
  同步更新其启动路径，避免旧 `dist` 配置覆盖全局设置；没有该条目时不新增。
  这份机器专属配置继续保持 Git 忽略，不提交绝对路径。
- Skills：`~/.agents/skills/contribbot-<目录名>` 直接链接到仓库 `skills/<目录名>`。
  Windows 使用 junction，不需要开启开发者模式；其他系统使用目录符号链接。
  此路径是用户级 Skills 位置，不随 `CODEX_HOME` 改变。
- 本地执行助手：随 `contribbot-todo/scripts/contribbot-exec.mjs` 链接可用，
  根据脚本真实路径定位源码，不依赖当前工作目录。setup 写配置前实际运行
  `check --schema` 探测启动，失败则不改配置和链接；`--dry-run` 不启动探测。
- 顾问 Runner：随 `contribbot-consult/scripts/contribbot-run.mjs` 链接可用，
  同样通过脚本真实路径发现源码，setup/check 运行 `--schema`，不调用模型。
- MCP 启动检查：执行精确配置命令并发送 `initialize`，校验 JSON-RPC 输出；
  使用合成认证标记避免 GitHub 登录检查，不调用工具、不联网，不代表真实认证已通过。
- 旧副本：检查上述目录和 `$CODEX_HOME/skills`，仅备份并移出 frontmatter
  `name` 与源码相同的 contribbot Skills，避免重复发现；无关 Skills 原样保留。
- 不改未选择的宿主和 contribbot 项目数据。仓库已不再提供 `.mcp.json`（2026-12-06，见包边界设计 D3），
  不在已知宿主列表中的宿主需要手动注册下方的源码启动参数。

### Claude Code

`--host claude-code` 管理本机 Claude Code 的 contribbot 开发配置：

- MCP：用户级条目 `mcpServers.contribbot`，位于 `~/.claude.json`；设置 `CLAUDE_CONFIG_DIR`
  时为 `$CLAUDE_CONFIG_DIR/.claude.json`。这是 `claude mcp add --scope user` 写入的同一位置
  （Claude Code 2.1.300 实测）。写入 `{type: "stdio", command, args}`，保留原条目的 env 等字段，
  其他 MCP 和 Claude Code 自己的状态字段原样保留。
- Skills：`~/.claude/skills/contribbot-<目录名>`，或 `$CLAUDE_CONFIG_DIR/skills/...`。
  两个宿主的 Skills 目录如果实际是同一个物理目录，只建立一套链接。
- 拒绝：`contribbot` 是远程（url / 非 stdio）条目；`settings.json` 中启用了名称含
  `contribbot` 的插件。不自动卸载插件。
- 只提示不改：某个目录下的 local scope `contribbot` 条目（在那个目录里优先于用户级）；
  checkout 内存在 `.mcp.json`。
- **Claude Code 运行时会改写 `~/.claude.json`。** 先退出 Claude Code 再运行 setup；
  若提示配置在规划后被改动，重新运行即可。完成后用 `dev:check` 确认，在 Claude Code 中用
  `claude mcp get contribbot` 查看最终生效的启动路径与连接状态。
- 只看 Claude Code 自身配置，不检查其他宿主的项目级或插件目录中的重复安装。

当前命令针对本仓库已有 Skills，不自动清理将来被源码删除或重命名的 Skills。
发现同名但归属不同的目标、无法识别的失效链接、HTTP MCP 或已启用的 contribbot
插件时停止，不猜测归属或自动卸载插件。其他工作区、额外插件目录中的重复安装需要单独检查。

**源码直连不等于已有进程热重载。** MCP 源码改动后需重新连接 MCP 或重启 Codex；
Skill 没有显示更新时也重启 Codex。正在进行的会话可能仍保留旧上下文。
`dev:check` 分别报告磁盘配置/链接、Todo/Runner 源码执行助手与 MCP 启动结果；
探测有界执行 `check --schema`、`--schema` 和 `initialize` 并解析结果，
不创建 Todo、不运行任务验收命令。
它不证明当前 MCP 会话已刷新、业务验收通过，也不验证 GitHub 登录。
它不遍历其他仓库、父目录或 profile 的配置。其他目录若仍加载旧版本，在该目录执行
`codex mcp get contribbot` 查看最终生效的启动路径，检查是否有更高优先级的覆盖。

### 备份与恢复

有变化才建立备份。原配置与旧 Skills 路径会逐项打印：

```text
~/.codex/contribbot-dev-backups/<时间-UUID>/config.toml
~/.codex/contribbot-dev-backups/<时间-UUID>/<旧 Skill 目录>
~/.agents/contribbot-dev-backups/<时间-UUID>/<旧 Skill 目录>
<contribbot 仓库>/.codex/contribbot-dev-backups/<时间-UUID>/config.toml
~/.claude/contribbot-dev-backups/<时间-UUID>/.claude.json
~/.claude/contribbot-dev-backups/<时间-UUID>/<旧 Skill 目录>
```

设置 `CODEX_HOME` 时第一、二项随之改变；设置 `CLAUDE_CONFIG_DIR` 时最后两项随之改变。备份位于 Skills 扫描目录之外，setup 不自动清理。
如果 Skills 根目录被重定向到其他位置，旧副本备份放在实际 Skills 根目录的同级，
保证目录移动不跨盘。移动前再次核对文件与链接身份，预览后发生变化则停止重算。
配置通过 TOML 解析器保留值；需要更新时会重新序列化，注释和排版会被规范化，
原文保存在备份中。备份可能包含原配置的敏感值，不要提交或分享。

安装中普通错误会撤回已经建立的链接、还原已经移走的副本；配置最后才替换。
断电、强制终止或并发外部修改不保证自动恢复。脚本使用
`~/.contribbot-dev-setup.lock`（2026-12-06 起，所有宿主共用一把锁；此前为
`$CODEX_HOME/.contribbot-dev-setup.lock`）防止两个 setup 同时运行；异常退出留下锁时，
先确认没有 setup 进程再移除该锁。

需要恢复时，先退出 Codex，检查备份与执行后的配置是否又被修改：

1. 仅移除新建的 `contribbot-*` **链接本身**，不要递归删除链接目标。
2. 将打印出的旧 Skill 备份移回原目录，遇到已有目录先检查，不覆盖。
3. 对照备份恢复 `mcp_servers.contribbot`。只有确认没有后续配置改动时才恢复整份配置；
   全局与仓库覆盖配置分别处理。首次安装原本没有配置的情况，只移除本次新增的 MCP 条目。
4. 重启 Codex。

### 一键移除开发环境

```bash
pnpm dev:remove --dry-run       # 预览移除范围，不修改任何文件
pnpm dev:remove                 # 备份、移除、验证，成功后清理本次配置备份
pnpm dev:remove --keep-backups  # 移除并验证，但保留本次配置备份
pnpm dev:remove --host all --checkout ../contribbot-use   # 与 setup 用相同的宿主和 checkout
```

只移除指向**所选 checkout** 的条目和链接；指向其他 checkout 的保持原样并提示。

移除不是恢复整份历史配置，也不是切回 npm 版本：

- 只从全局及本仓库 `.codex/config.toml` 移除启动参数指向当前源码的
  `mcp_servers.contribbot`；其他 MCP、模型、项目等配置值保留。
- 只解除 `~/.agents/skills/contribbot-*` 中指向当前仓库对应 Skill 的链接。
  不递归删除，不删除源码、依赖或 `~/.contribbot` 项目数据。
- 执行助手随 todo Skill 链接一起不可发现，无额外全局 shim 或注册表要清理；
  移除不要求执行助手源码、tsx 或构建可用。手动使用源码绝对路径仍可调用，
  移除开发接入不是撤销本机文件的执行权限。
- 指向其他仓库、npm、HTTP 的 MCP，或被替换成普通目录的 Skills，保持原样并提示。
- 不自动恢复 setup 时备份的旧 Skills，否则会重新启用旧版。
- 即使移除后 config 为空，也保留该文件，不删除用户配置文件本身。
- 在写配置前保存原文备份；写完重新读取、解析并核对预期值，确认链接已移除，
  然后才删除**本次移除**生成且内容未变的 `config.toml` 备份。
  历史 setup 备份和旧 Skills 备份不会被批量清理，可能留下空的备份目录。
- 校验或更新失败时尝试恢复本次已改动内容，并保留备份；遇到并发修改则拒绝覆盖，
  报告需要人工恢复。备份清理失败不撤回已验证的移除，输出保留路径。

验证范围是磁盘配置和链接，不是宿主内存中的连接状态。移除后重启 Codex，
让已有连接退出。重新接入仍执行 `pnpm dev:setup`。

### 为什么会显示仓库内的 config.toml

`MCP: OK <仓库>/.codex/config.toml` 表示发现并检查了一份**原本存在**的仓库覆盖配置，
不是 setup 新建了它。本机原有条目指向 `dist/mcp/index.js`，优先于全局开发配置，
因此 setup 更新了这个已有条目。没有仓库配置或没有 contribbot 条目时，
setup 只安装全局 MCP，不新增仓库条目。`OK` 只表示磁盘启动参数符合预期。

## 清空自测数据

```bash
pnpm data:reset             # 默认只预览绝对路径、文件数和字节数
pnpm data:reset --dry-run   # 同上
pnpm data:reset --yes       # 确认永久删除当前用户的 ~/.contribbot
pnpm test:data-reset       # 仅在隔离临时 HOME 中测试
```

适合开发期间反复从空状态开始。**执行前停止使用该数据目录的 MCP、Web 和巡检进程。**
旧备份不包含备份之后新增的数据；此命令不会再备份，也不会自动恢复旧备份。
需要保留当前数据时，先另行备份再执行。

- 只处理 `os.homedir()` 下精确的 `.contribbot` 目录；不接受任意删除路径。
- 会删除其中的所有本地项目配置、Todo、知识、上游记录和 Agent 配置/运行记录。
  下一次 init 可重新生成配置，但不会自动找回已删除的数据。
- 不删除相邻 `.contribbot-backups`，不修改 `.codex`、Skills、源码或项目 `.catpaw`。
- 拒绝根目录/嵌套 symlink、junction、特殊文件、含 `.git` 的仓库/worktree，
  以及具有 `HEAD`、`objects`、`refs` 结构的疑似裸 Git 仓库。
  遇到这些情况先单独核对与保留，不提供 `--force` 绕过。
- Node 文件 API 跨平台实现；先检查绝对路径和完整清单，再核对状态，
  逐个删除已列出的文件，最后只移除空目录，不通过 shell 执行递归删除。
- 无数据时安全退出；默认预览和未知参数不会删除。运行中发生变化或权限错误时停止，
  **可能已有部分文件删除**，不承诺原子回滚，也不是恶意并发进程的安全沙箱。
  若其他进程在检查与删除之间主动把祖先目录换成指向外部的链接，仍可能越界删除；
  必须在可信本地环境、停止并发写入/路径修改后使用。
- 多 worktree 目前仍共享用户数据，此命令不是“只清理当前工作空间”。
  分工与隔离方案见 `docs/development/worktree-workflow.md`。

## 本地 MCP Server

不要用 `npx contribbot-mcp@latest`：npm 上的 0.0.3 发布于 2026-03-22，早于 schema v3、
Todo 六态和受管执行，与现在的数据不匹配。仓库因此删除了原来指向它的 `.mcp.json`，
Python 巡检找不到源码时也直接报错，不再回退到 npm（2026-12-06，见
[包边界设计](../plans/2026-12-06-package-boundary-design.md) D3）。

所有源码入口（MCP 的 `scripts/dev-mcp.mjs`、todo Skill 的 `contribbot-exec.mjs`、
consult Skill 的 `contribbot-run.mjs`、Python 巡检）共用 `scripts/source-launch.mjs` 启动。

以下 JSON 只表示启动参数；不同宿主的配置包装格式不同，不能直接作为 Codex 配置使用。
开发时，让 MCP 客户端运行当前源码：

```json
{
  "contribbot": {
    "command": "node",
    "args": [
      "D:/dev/darkingtail/contribbot/scripts/dev-mcp.mjs"
    ]
  }
}
```

### Codex

本机 `codex mcp add --help` 确认其配置文件为 `~/.codex/config.toml`。
开发态条目示例：

```toml
[mcp_servers.contribbot]
command = "node"
args = [
  "D:/dev/darkingtail/contribbot/scripts/dev-mcp.mjs"
]
```

这是手工配置示例；推荐使用 `pnpm dev:setup` 自动生成实际机器路径并备份配置。
脚本使用当前 Node 的绝对路径，避免宿主 PATH 与终端不同。

先在 contribbot 仓库根目录安装依赖：

```bash
pnpm install
```

也可以直接启动本地 MCP Server 做 stdio 调试：

```bash
pnpm dev
```

修改 MCP/Core 源码后，重启 AI 会话或 MCP 连接，使宿主重新加载源码。
移除脚本仍识别此前精确的两参数/三参数 tsx 配置，不删除未知组合或其他 checkout。

### 工具组（2026-12-10，工具分层 T1、T3）

默认只注册主链路的 34 个工具（`main` 方案：project、todo、execution、upstream、delivery，
加自检工具 `contribbot_tools`）。纯 GitHub 封装、Knowledge、Consult、巡检记录、Bounty 默认关。
在会话里调用 `contribbot_tools` 可以看到当前开了哪些组。

| 方式 | 写法 | 备注 |
|------|------|------|
| 设置文件 | `~/.contribbot/settings.yaml`：`tools: { profile: main, enable: [github], disable: [] }` | 方案：`main`、`full`（全部 72 个）、`patrol`（49 个） |
| 环境变量 | `CONTRIBBOT_TOOL_GROUPS=main,+github,-upstream` | 第一项是方案名时整个替换设置文件；只写 `+组`、`-组` 时在设置文件基础上增减 |

只在 MCP 启动时读一次，改了要重连 MCP 或重启宿主。组名或方案名写错时 MCP 启动失败并报出名字，
`pnpm dev:check` 的 MCP 启动探测也会因此失败。Python 巡检启动 MCP 时固定用 `patrol` 方案，不受这里影响。
分组明细见[工具分层设计](../plans/2026-12-05-tool-layering-design.md)。
T3 合并后的旧名对照：`project_status/archive/restore` → `project_lifecycle(action)`；
`todo_restore/reopen/delete/compact` → `todo_maintain(action)`；`todo_resume`、`todo_check` → `todo_context(mode)`；
`upstream_detail` → `upstream_list(version)`；`sync_history` → `upstream_sync_check(history=true)`；`consult_start` 已删除。

## 本地执行助手

`contribbot-exec` 与 MCP 同属 Node 包，不是 Python Agent 命令。
开发接入后，助手读取本地 todo Skill 的“执行入口发现”，使用其自带脚本：

```powershell
node "<已加载的 contribbot-todo Skill 绝对目录>/scripts/contribbot-exec.mjs" check --schema
```

路径由宿主实际 Skill 位置取得，不要求用户手填机器路径，不搜索远端 MCP 文件系统。
脚本通过真实链接定位 checkout，加载其 tsx 和显式 tsconfig，再在同一 Node 进程中
执行 `packages/mcp/src/cli/execution.ts`。源码更新后下次调用立即使用新源码；
不读 dist，因此不存在拿旧 dist 冒充新源码的回退。cwd、stdin 和参数保持原样。

缺少源码、依赖或复制的 Skill 不在源码 checkout 中时，返回明确错误；
不自动下载、改 PATH 或转用其他版本。发布安装用户另行使用其已安装且兼容的
CLI；这不表示单独复制一份 Skill 就安装了执行助手。

隔离验证入口：

```sh
pnpm test:dev-setup
pnpm test:dev-exec-smoke
```

前者覆盖安装/移除及执行入口；后者使用临时 HOME、独立数据和 Git 仓库，
经 Skill 链接调用源码 CLI 与源码 MCP，执行真实失败、修复、恢复及收尾场景。
不安装到个人目录、不写测试仓库业务代码、不联网；其中用户决定是脚本模拟。
启动探测通过不等于完整业务验证，也不证明正在运行的 MCP 已加载同一源码。

## 本地 Skills

### 顾问执行入口

```powershell
node "<已加载的 contribbot-consult Skill 绝对目录>/scripts/contribbot-run.mjs" --schema
```

MCP 的 `consult_prepare`/`consult_request` 只准备和登记，Runner 才运行指定 Turn。
它加载 Core 与 Agent Runtime 的源码；worker 也使用对应的源码条件。
调用、观察和恢复见 [Consult V1](consult-v1.md)。这不要求全局安装 Runner，
也不会因一次 `dev:setup` 自动授权顾问、激活在途请求或启动常驻服务。

开发态 Skills 位于：

```text
D:\dev\darkingtail\contribbot\skills\
```

例如：

```text
skills/init/SKILL.md
skills/dashboard/SKILL.md
skills/project-onboard/SKILL.md
```

新建会话后确认实际读取的 Skill 路径。也可以在当前会话中明确要求读取仓库内的 Skill 文件：

```text
请读取并使用 D:/dev/darkingtail/contribbot/skills/init/SKILL.md。
```

执行 `pnpm dev:setup` 后，`~/.agents/skills/contribbot-init` 等目录应链接到上述源码。
`pnpm dev:check` 会确认所有当前 Skills 的链接目标，旧副本不作为开发态验证依据。

## 推荐调试流程

在目标仓库目录中执行初始化：

```bash
uv run --project D:/dev/darkingtail/contribbot/packages/agent contribbot init
```

`init` 会：

1. 从当前 Git 仓库的 `origin` 识别 `{platform, instance, path}` 完整仓库身份；
2. 显式传该对象调用 MCP 的 `project_init` 工具，不从展示文字推断身份；
3. 初始化或读取 `config.yaml`；
4. 保持当前仓库作为项目主体，parent 仅是关系事实，不重定向项目；
5. 输出当前项目、活动 Todo 的 Phase/Next 恢复上下文和全局已跟踪项目；
6. 不执行 Patrol，不创建 Todo，不写 Knowledge，不修改 GitHub。

针对 fork 仓库，数据目录仍以请求仓库的完整身份为准。例如：

```text
请求仓库：{platform: github, instance: "https://github.com", path: darkingtail/antdv-next}
项目主体：请求仓库本身；parent 关系另行核实，不改变归属
数据目录：~/.contribbot/projects/v1/<请求仓库的 repositoryDigest>/
```

初始化后再执行只读巡检：

```bash
uv run --project D:/dev/darkingtail/contribbot/packages/agent contribbot patrol darkingtail/antdv-next --no-input
```

## 会话内测试提示词

```text
请使用当前开发态 contribbot MCP。
请读取 D:/dev/darkingtail/contribbot/skills/init/SKILL.md。
初始化当前仓库上下文，然后执行只读检查。
不要创建 Todo，不写 Knowledge，不创建 Issue/PR，不修改 GitHub。
```

## 本地应用 API 与数据视图（A1、A2 2026-12-10；数据视图、A3、B1 2026-12-12）

界面只通过这个本机 HTTP 服务读写数据（设计见
[本地应用 API](../plans/2026-12-05-local-app-api-design.md)）。写操作只有本地操作：Todo（B1）、上游 daily 的 skip 和知识提案的应用 / 驳回（B2），都不发网络请求；同一个服务也提供数据视图页面：

```bash
pnpm app
```

启动后会打印一次性登录地址 `http://127.0.0.1:4173/?code=…`。浏览器打开它一次即换成 cookie，
随后停在数据视图；登录地址只能用一次，丢了就重启服务拿新的。
令牌写在 `~/.contribbot/app/server.json`（仅本人可读），其他客户端用 `Authorization: Bearer <令牌>`：

```bash
curl -H "Authorization: Bearer $(node -p "require(require('os').homedir()+'/.contribbot/app/server.json').token")" http://127.0.0.1:4173/api/v1/projects
```

| 项 | 内容 | 备注 |
| --- | --- | --- |
| 端口 | 默认 4173，`pnpm app --port <n>` 改；被占用就报错 | 旧 Web UI（`pnpm web`）已于 2026-12-12 删除 |
| 读取接口 | `health`、`projects`、`projects/{digest}`、`.../todos`、`.../todos/{todo_id}`、`.../upstream`、`.../patrol/latest`、`.../knowledge`、`.../knowledge/{name}`、`attention`、`events` | 前缀 `/api/v1/` |
| 写接口（B1） | `POST .../todos`（不带 issue 引用）、`.../todos/{id}/status`、`/notes`、`/cancel`、`.../todos/archive/preview`、`.../todos/archive` | 只收同源或无 Origin 的 JSON 请求；带上看到的版本号（改状态还带看到的状态），过期返回 409。规则和 MCP 工具是同一套 core 代码 |
| 单实例 | 同一个数据目录只能跑一个；退出时删除 `server.json` | 进程被强杀留下的旧文件会在下次启动时被替换 |
| 停止 | Ctrl+C | — |
| 数据视图 | 总览（需要你 / 等别人 / 项目卡片，可按 active/archived/all 筛选）、跨项目 Todo、巡检；项目页分概要、Todo、上游、巡检、知识；Todo 页含执行历史、实现记录和带来源的下一步建议 | 页面文件在 `packages/app-server/public/`，无依赖、无构建；只请求本服务的 `/api/v1/`，数据变化经 `events` 自动刷新 |
| 页面上的写操作 | 项目 Todos 页：新建、归档（先预览再勾选确认）；Todo 页：改状态、加笔记、带理由取消；Upstream 页：跳过某条 daily commit；Knowledge 页：展开看待审提案，应用或带理由驳回 | 领取、建 issue、提 PR、评论等要连 GitHub 的操作只提示去 Agent 里做 |
| 安全 | 页面只允许同源脚本、样式和请求（CSP），不允许被嵌入框架；存储的 Markdown 一律按纯文本显示 | 以后嵌入 Orca 面板（S6）时再放开 `frame-ancestors` |

## 本机验证（`pnpm verify:local`，2026-12-12）

在要验收的机器上（1.0 两周试用定在 macOS）跑一次，结果写成一份报告：`docs/progress/verify-<本地日期>-<时分>.md`（不进 git）。

前提：在 `contribbot/` 目录里运行（不是上一级）；Node ≥ 22.18（`app-server`、`runner` 的要求，根 `package.json` 的 `engines` 也写了）；pnpm 由根 `package.json` 的 `packageManager` 固定为 10.34.9，`corepack enable` 后自动用这个版本（老版本 corepack 取最新 pnpm 会因为新版打包方式变了而启动失败，2026-12-13 在 Debian 的 corepack 0.24 上遇到过）；Python 部分要 `uv`。报告会把低于 22.18 的 Node 标成失败。

```bash
pnpm verify:local                 # 环境 + 退出条件 6 的自动化检查 + 每个 profile × 角色的 provider inspect
pnpm verify:local --skip-checks   # 只看环境和 Provider
pnpm verify:local --real-calls    # 另外对每个满足 advisor 的 profile 做一次 Consult smoke（真实模型调用，合成数据）
```

| 部分 | 做什么 | 备注 |
| --- | --- | --- |
| 环境 | 记录系统、node、pnpm、uv、srt 版本，git 提交、分支、未提交文件数 | srt 没装会标出来 |
| 自动化检查 | `pnpm typecheck`、`pnpm test`、`pnpm agent:test`、`pnpm test:execution-smoke` | 退出条件 6 |
| 旧配置 | `~/.contribbot/agent.json` 里还写着 `"backend": "codex"` 就算失败 | 改成 `"provider"` |
| Provider | `providers.yaml` 里每个 profile 对 advisor、analyst、worker 各跑一次 `provider inspect`；统计每个角色有几个 profile 满足 | 退出条件 2 要两个**不同的 Agent**；两个 profile 可能包的是同一个 Agent，报告提醒你确认 |
| 手动项 | 列出每个 analyst profile 的 patrol 命令、每个 worker profile 的 remediate 命令 | 会动真实仓库或 GitHub，脚本不替你跑 |

只读：不提交、不推送、不改配置。失败项让命令以非零退出。

## 验证与限制

- 基础功能此前验证：MCP 测试 127 个、Agent 测试 30 个通过，MCP 构建通过。
- 开发安装脚本有独立测试，覆盖配置保留、备份、重复执行、冲突拒绝、失败恢复和源码链接。
- 2026-09-15 本机验收：安装测试 15 个、MCP 测试 127 个通过，构建通过；
  11 个 Skills 源码链接通过检查，真实 MCP 握手列出 59 个工具（包含 `project_init`）。
  `codex mcp get contribbot` 已确认仓库覆盖配置最终使用 TypeScript 源码入口。
  这不等于当前已打开会话的工具目录已刷新；仍需重连或重启宿主。
- Agent 测试使用独立的 `--basetemp`，避免本机默认 pytest 临时目录的权限问题。
- 2026-10-02 的 Web v3 HTTP/API、桌面及手机尺寸浏览器交互检查已通过，
  使用合成临时 HOME；不代表用户实际数据验收或完整 schema 升级完成。
- 开发安装命令会修改本机 Codex（及所选的 Claude Code）配置并链接全局 Skills，但不实现自动进程热重载。
- 2026-12-06 K2（Linux 临时 HOME，非 macOS 实机）：安装测试 53 个通过；
  在固定提交的 worktree 使用副本上 `--host all` 完成 setup → check → remove，
  Claude Code 2.1.300 的 `claude mcp get contribbot` 显示用户级条目已连接，
  移除后保留了 Claude Code 运行期间写入的字段。未验证：Claude Code 会话内是否发现
  `~/.claude/skills` 下名称含冒号（如 `contribbot:todo`）的 Skills；macOS 实机运行。
- CLI `init` 输出上下文，不会修改其他 AI 会话，也不会永久设置默认 repo。
- 本地数据仍是真实的 `~/.contribbot` 数据；初始化可能创建配置，巡检会写本地审计文件。
