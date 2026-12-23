# Orca 面板嵌入验证（S6）

日期：2026-12-22 至 2026-12-23，Asia/Shanghai。
状态：**已在真实 Orca 里验证，待用户决定是否采用**。两个开发插件已卸载，临时服务已停。
上位文档：[1.0 做完标准](2026-12-04-v1-definition-of-done.md) §7.3 L2、§7.4 S3/S6、§7.5；[本地应用 API 设计](2026-12-05-local-app-api-design.md) §5。
环境：macOS，Orca 1.4.281（commit 4177291）；contribbot 基线 `d249bf1`。

## 1. 结论

| 问题 | 结论 | 依据 | 备注 |
| --- | --- | --- | --- |
| 面板能不能直接加载 `http://127.0.0.1:<端口>` 的页面 | **不能**（源码和实测一致） | §2、§4.1 | 限制在 Orca 一侧，没有找到可放开的权限声明；改 app-server 的 `frame-ancestors` 没有用 |
| 同一套前端能不能在面板里用 | **能，只读**（已实测） | §3、§4.2 | 前端文件随插件打包，数据由插件的 worker 代取 |
| app-server 要不要改 | 不用 | §3 | 令牌、只监听 127.0.0.1、Host、Origin、CSP 全部保持原样 |

## 2. 为什么不能直接嵌入

Orca 桌面版的面板运行在独立的 webview 里，来源是 `orca-plugin-frame://<插件键>/`。以下来自 1.4.281 程序包内的代码：

| 层 | Orca 的做法 | 对本地页面的影响 | 备注 |
| --- | --- | --- | --- |
| 内容策略 | `frame-src 'none'`、`connect-src 'self' data: blob:` | iframe 和 fetch 都被拒 | 插件自己的 CSP 不能放宽它 |
| 请求拦截 | `onBeforeRequest` 取消所有不属于本插件的请求 | 同上，与内容策略无关 | 日志写「plugin frames have no network」 |
| 代理 | 会话代理指向一个拒绝一切连接的本机端口，且不绕过回环地址 | 即使前两层漏掉也连不出去 | — |
| 导航 | `will-frame-navigate`、`will-redirect` 拦截非本插件地址 | 不能把整个面板跳到本地页面 | 只能用 `shell.openExternal` 打开系统浏览器 |

官方文档（`docs/reference/plugin-authoring.md`）的说法一致：面板没有网络，也没有「网址面板」这类贡献点。

app-server 自己也会拒绝（2026-12-22 在 Mac 上用 curl 核实，临时数据）：

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| 页面响应头 | `frame-ancestors 'none'`、`X-Frame-Options: DENY` | 不允许被嵌入 |
| 不带令牌读 API | 401 | — |
| 以 `orca-plugin-frame://…` 为 Origin 写入 | 403 | — |
| CORS 头 | 没有 | 跨域页面读不到内容 |
| 登录 Cookie | `HttpOnly; SameSite=Strict` | 跨站 iframe 里预计带不上；没有实测 |

## 3. 替代方案：同一套前端 + worker 代取数据

```
面板（index.html、app.js、view.js、styles.css，与浏览器版相同）
  └ bridge.js：把 fetch / EventSource 换成 plugin.request / plugin.on
      └ worker.mjs（Node 进程）：读 server.json，带令牌请求 127.0.0.1
          └ app-server（不变）
```

| 点 | 做法 | 备注 |
| --- | --- | --- |
| 前端 | 构建时从 `packages/app-server/public` 复制，只在 `index.html` 加两个标签 | 仍是一套前端，不违反 §7.5 |
| 令牌 | worker 每次请求时读取，只放在请求头里 | 不进面板、插件文件、URL、日志 |
| 令牌误发 | `server.json` 记录的进程已不在时不发请求；不跟随重定向 | 防止端口被别的程序占用 |
| 范围 | 只读：worker 只发 GET，只允许 `/api/v1/`；面板隐藏写按钮 | 要不要开放写操作由用户决定 |
| 实时刷新 | worker 订阅 `/api/v1/events`，再推给面板 | Orca 可能随时停掉 worker，面板每 30 秒重新请求一次订阅 |
| 大小上限 | Orca 限制单次回答 1 MiB，超过时提示去浏览器看 | — |
| 权限 | 不声明任何 Orca 能力；但 `trusted-worker` 会以用户身份运行 Node 代码 | 加载需要 `--approve` |

## 4. 验证

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| `packages/orca-plugin` 测试 | 7 通过 | 2026-12-22，Mac 上的专用克隆；Linux 上也通过 |
| 包边界测试 | 13 通过 | 同上 |
| app-server 测试 | 42 通过 | 同上；代码没改 |
| `orca plugin validate` | 插件和探针都 ok | 离线检查，不加载 |
| 真实加载、交互、截图 | 通过 | 2026-12-23，用户批准后临时加载，见下 |

### 4.1 直接嵌入：探针

临时面板（`sandboxed-ui`，无权限），分别访问临时 app-server 和一个不设 CSP、允许任何跨域的对照服务。

| 尝试 | app-server | 对照服务 | 备注 |
| --- | --- | --- | --- |
| iframe | 被拦，空白 | 被拦，空白 | `CSP blocked frame-src` |
| fetch | 失败 | 失败 | `CSP blocked connect-src`；日志另写「plugin frames have no network」 |
| 整页跳转 | 未试 | 被拦，面板仍在原页 | — |
| 服务收到的面板请求 | 未记录 | **0 次** | 同机 curl 返回 200，说明服务本身可达，是 Orca 拦的 |

内容策略先拦下了请求，所以后面的请求拦截和代理两层没有被单独实测，仍是源码结论。

### 4.2 替代方案：contribbot 面板

数据为临时目录里的样例 Todo，没有读真实的 `~/.contribbot`。

| 检查 | 结果 | 备注 |
| --- | --- | --- |
| 总览、全局 Todos、项目 Todos、Todo 详情 | 正常显示 | 上游、巡检、知识标签没有逐个打开 |
| 状态筛选 | idea 6 条、done 0 条、全部 6 条 | 与样例一致 |
| 写操作 | 可见的写控件 0 个；直接 POST 返回 405 `read_only` | — |
| 实时刷新 | 在 Orca 外新增 Todo，约 0.8 秒后自动出现 | 没有手动刷新；只测了一次 |
| app-server 停掉 | 显示「app server is not running. Start it with: pnpm app」 | 截图 5；没有测重启后的自动恢复 |
| 令牌 | 插件文件、临时文件、两个插件的日志都不含真实令牌 | 用真实令牌值比对；截图为人工查看 |

限制：

- Orca 的 `--act` 不支持 HTML 面板，交互由临时脚本在面板内触发点击和选择事件，不是真人鼠标操作。脚本只放在 Mac 的构建产物里，已删除。
- 实测发现窄面板内容短时，顶部深色导航会被拉高占去近半屏，已在插件的 `panel.css` 修正，截图 5（短页面）确认有效。
- 宽度不超过 800px 时，前端本来就隐藏「Live」状态文字，所以窄面板里看不到实时连接是否断开。
- 只在 Orca 1.4.281、浅色主题下测过。

截图不进仓库，放在会话共享笔记目录的 `s6-shots/`。

## 5. 改动

| 位置 | 内容 | 备注 |
| --- | --- | --- |
| `packages/orca-plugin` | 新包：清单、worker、桥接脚本、构建脚本、测试 | 无依赖 |
| `pnpm-lock.yaml` | 加一行空的导入项 `packages/orca-plugin: {}` | 边界测试要求每个包都有 `package.json`，新包因此要登记 |
