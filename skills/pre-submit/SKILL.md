---
name: contribbot:pre-submit
description: "提交前检查：审查 PR 变更、CI 状态、review 评论、安全告警，确认合并就绪。触发词：'pre-submit'、'提交检查'、'合并前检查'。"
metadata:
  author: darkingtail
  version: "3.0.0"
  argument-hint: <repository> <pr_number>
  tool-groups: "todo delivery"
  optional-tool-groups: "github"
---

# Pre-Submit — 提交前检查

通过 MCP 工具对 PR 做合并前全面检查。

> 工具组：需要 `todo`、`delivery`（默认开启）。可选 `github`（默认关闭）：下文用到该组工具的步骤，未开启时改用宿主自己的 GitHub 能力（例如 `gh`），`gh` 命令加 `-R {owner}/{repo}`（GitHub.com 的 path）。缺工具时用 `contribbot_tools` 查看当前开启的组。

## 前置

- 从已确认会话项目或用户线索核实完整 `{platform, instance, path}`，
  并明确 PR 编号；工具显式传完整对象。当前 PR 检查仅支持 GitHub.com。

## 步骤

### 1. PR 概览

调用 `pr_summary`，参数：`repo`、`pr_number`。
github 组未开启时：`gh pr view <n>` 和 `gh pr diff <n> --name-only`。

确认 PR 描述清晰、变更范围合理。

### 2. Review 评论检查

调用 `pr_review_comments`，参数：`repo`、`pr_number`。
github 组未开启时：`gh pr view <n> --json reviews,reviewDecision` 和 `gh api repos/{owner}/{repo}/pulls/{n}/comments`。

逐条检查：
- 是否有未回复的评论
- 是否有 CHANGES_REQUESTED 未解决
- 如需回复：调用 `pr_review_reply`（repo、pr_number、comment_id、body）；github 组未开启时用
  `gh api repos/{owner}/{repo}/pulls/{n}/comments/{comment_id}/replies -f body=...`。回复是公开写入，先确认正文

### 3. CI 状态

调用 `actions_status`，参数：`repo`、`pr_number`。
github 组未开启时：`gh pr checks <n>`，它同样只看该 PR head 提交的 checks。

工具会先解析该 PR 的 head SHA，再只查询该 SHA 对应的 workflow runs 和 check runs。
确认目标 PR 自己的 checks 全部通过；不得用仓库最近一次成功运行代替 PR 检查结果。

### 4. 安全检查

调用 `security_overview`，参数：`repo`。
github 组未开启时：`gh api repos/{owner}/{repo}/dependabot/alerts` 和 `gh api repos/{owner}/{repo}/code-scanning/alerts`；
没有权限时报告「未检查」，不当作没有告警。

确认无 critical/high 级别未处理告警。

### 5. Todo 关联

调用 `todo_list`，参数：`repo`。

查找该 PR 对应的 Todo；已关联则不重复更新。不根据 PR 状态更改 Todo 主状态。
尚未关联且用户意图明确时，只调用 `todo_update`（repo、item、pr={pr_number}）。
若 `pr_create` 远端成功但本地关联失败，按原请求恢复，不用此更新代替在途日志处置。

### 6. 输出报告

```
## Pre-Submit Report — {repo} PR #{pr}

| 检查项 | 状态 | 详情 |
|--------|------|------|
| PR 描述 | pass/warn | {备注} |
| Review 评论 | pass/warn/fail | {N 条未回复} |
| CI 状态 | pass/fail | {check 名称和状态} |
| 安全告警 | pass/warn | {N 条告警} |
| Todo 关联 | pass/skip | {todo ref} |

### 合并就绪度: Ready / Not Ready

{如 Not Ready，列出阻塞项}
```
