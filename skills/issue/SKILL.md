---
name: contribbot:issue
description: "Issue 管理：浏览、查看详情、创建、关闭、评论。触发词：'issue'、'问题列表'、'创建 issue'、'关闭 issue'。"
metadata:
  author: darkingtail
  version: "3.0.0"
  argument-hint: <repository> [action] [args...]
  tool-groups: "delivery"
  optional-tool-groups: "github"
---

# Issue — Issue 管理

通过 MCP 工具管理 Issues。

> 工具组：需要 `delivery`（默认开启）。可选 `github`（默认关闭）：下文用到该组工具的步骤，未开启时改用宿主自己的 GitHub 能力（例如 `gh`），`gh` 命令加 `-R {owner}/{repo}`（GitHub.com 的 path）。缺工具时用 `contribbot_tools` 查看当前开启的组。

## 前置

- 使用已确认会话项目，或核实用户提供的仓库线索，构造完整
  `{platform, instance, path}`。每次仓库范围工具显式传该对象；
  当前 Issue 工具只支持 GitHub.com，不把其他平台交给 GitHub API。

## 动作路由

根据用户意图分流（如不明确，默认 **list**）：

| 意图 | 动作 | MCP 工具 |
|------|------|----------|
| 浏览 issues | list | `issue_list` |
| 查看详情 | detail | `issue_detail` |
| 创建 issue | create | `issue_create` |
| 关闭 issue | close | `issue_close` |
| 写评论 | comment | `comment_create` |

`issue_create`、`issue_close` 属于默认开启的 delivery 组（同时更新本地 Todo / 上游记录）。
`issue_list`、`issue_detail`、`comment_create` 属于 github 组，默认关闭；未开启时分别用
`gh issue list`、`gh issue view <n> --comments`、`gh issue comment <n>`，参数含义与下文相同。
评论是公开写入，无论用哪种方式都先给用户看正文并得到确认。

---

## list

调用 `issue_list`，参数：
- `repo`
- `state`（可选）：open / closed，默认 open
- `labels`（可选）：按标签过滤
- `query`（可选）：关键词搜索

---

## detail

调用 `issue_detail`，参数：`repo`、`issue_number`。

---

## create

调用 `issue_create`，参数：
- `repo`
- `title`
- `body`（可选）
- `labels`（可选）
- `auto_todo`（可选）：是否自动创建对应 todo
- `upstream_sha`（可选）：关联的 upstream commit SHA
- `upstream_repo`（可选）：upstream commit 来源的完整 `{platform, instance, path}` 对象；
  不能只传 `path`，不同实例的同名来源必须分别关联

创建后如有 `auto_todo`，工具会自动创建对应 todo。
如有 `upstream_sha`，工具会自动更新对应 upstream commit 状态。

---

## close

调用 `issue_close`，参数：
- `repo`
- `issue_number`
- `comment`（可选）：关闭时附加评论
- `todo_item`（可选）：同时标记对应 todo 为 done

---

## comment

调用 `comment_create`，参数：
- `repo`
- `issue_number`
- `body`
