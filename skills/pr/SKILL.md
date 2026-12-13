---
name: contribbot:pr
description: "PR 管理：浏览、摘要、创建、更新、查看 review 评论、回复 review。触发词：'pr'、'pull request'、'创建 PR'、'回复 review'。"
metadata:
  author: darkingtail
  version: "3.0.0"
  argument-hint: <repository> [action] [args...]
  tool-groups: "todo delivery"
  optional-tool-groups: "github"
---

# PR — Pull Request 管理

通过 MCP 工具管理 Pull Requests。

> 工具组：需要 `todo`、`delivery`（默认开启）。可选 `github`（默认关闭）：下文用到该组工具的步骤，未开启时改用宿主自己的 GitHub 能力（例如 `gh`），`gh` 命令加 `-R {owner}/{repo}`（GitHub.com 的 path）。缺工具时用 `contribbot_tools` 查看当前开启的组。

## 前置

- 使用已确认会话项目，或核实用户提供的仓库线索，构造完整
  `{platform, instance, path}`。每次仓库范围工具显式传该对象；
  当前 PR 工具只支持 GitHub.com，不把其他平台交给 GitHub API。

## 动作路由

根据用户意图分流（如不明确，默认 **list**）：

| 意图 | 动作 | MCP 工具 |
|------|------|----------|
| 浏览 PRs | list | `pr_list` |
| PR 摘要 | summary | `pr_summary` |
| 创建 PR | create | `pr_create` |
| 更新 PR | update | `pr_update` |
| 查看 review | reviews | `pr_review_comments` |
| 回复 review | reply | `pr_review_reply` |

`pr_create` 属于默认开启的 delivery 组（保存与 Todo 的关联）。其余工具属于 github 组，默认关闭；未开启时用
`gh pr list`、`gh pr view <n>` 加 `gh pr diff <n> --name-only`、`gh pr edit <n>`、
`gh api repos/{owner}/{repo}/pulls/{n}/comments`、`gh api repos/{owner}/{repo}/pulls/{n}/comments/{comment_id}/replies -f body=...`。
更新 PR 和回复评论是公开写入，无论用哪种方式都先给用户看内容并得到确认。

---

## list

调用 `pr_list`，参数：
- `repo`
- `state`（可选）：open / closed / merged，默认 open
- `query`（可选）：关键词搜索

---

## summary

调用 `pr_summary`，参数：`repo`、`pr_number`。

返回：author、status、变更文件、CI checks、reviews、mergeable。

---

## create

调用 `pr_create`，参数：
- `repo`：已初始化的管理项目，Todo 和请求日志归属这里
- `target_repo`（可选）：完整 PR 目标身份；省略时为 `repo`，无需初始化目标项目
- `title`
- `head`：目标不同时必须明确使用 `owner:branch`；相同时可使用关联 Todo 的分支
- `base`：目标不同时必须明确指定；相同时默认 `main`
- `body`（可选）
- `draft`（可选）
- `todo_item`（可选）：关联 todo ref 或稳定 ID；追加 PR 关联并保留已有 PR，不改变 Todo 主状态，停止期间恢复结果同样不覆盖生命周期

工具已完成关联时不再重复 `todo_update`，已关联请求的重放只是历史读回。
本地关联失败时按原 `pr_create` 参数（包括 `target_repo`）恢复原回执，不重新创建 PR。
旧单值 `pr` 和 `todo_update(pr=...)` 始终指管理仓库；上游 PR 使用完整身份关联。
查看、更新或回复该 PR 时，其他 PR 工具的 `repo` 传目标身份。
只有传入 `todo_item` 的创建才登记请求日志；未关联 Todo 的创建和未登记的外部发布
不受此日志保护，结果未明时不得将新建请求当成恢复。
`todo_detail` 独立展示关联 PR 的远端进度及观察时间；未知不等于关闭。
关联或合并事实不自动代表整体验收通过，来源/参考 PR 也不自动成为必需交付。
开发版创建请求会附加隐藏的 `contribbot:pr-op` 关联标记；网络超时后查询不到
原标记也不能推断“没有创建”。此时保留待核实结果，不通过更换参数再次发布。

---

## update

调用 `pr_update`，参数：
- `repo`
- `pr_number`
- 可选字段：`title`、`body`、`state`、`draft`

---

## reviews

调用 `pr_review_comments`，参数：`repo`、`pr_number`。

返回每条评论的 ID、文件、行号、内容、作者。

---

## reply

先调用 `pr_review_comments` 获取评论列表，让用户选择要回复的评论。

然后调用 `pr_review_reply`，参数：
- `repo`
- `pr_number`
- `comment_id`
- `body`
