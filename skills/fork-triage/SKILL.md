---
name: contribbot:fork-triage
description: "Fork 同源追踪决策：评估上游 commits 对二开分支的影响，决定 cherry-pick 策略。适用于场景 #3（fork+二开）和 #5（fork+二开+跨栈）。触发词：'fork triage'、'cherry-pick 评估'、'二开同步'、'上游影响评估'。"
metadata:
  author: darkingtail
  version: "3.0.0"
  argument-hint: <repository>
  tool-groups: "project upstream delivery"
  optional-tool-groups: "github"
---

# Fork Triage — 同源追踪决策

通过 MCP 工具评估 fork source 的 commits 对二开分支的影响，辅助 cherry-pick 决策。

> 工具组：需要 `project`、`upstream`、`delivery`（默认开启）。可选 `github`（默认关闭）：下文用到该组工具的步骤，未开启时改用宿主自己的 GitHub 能力（例如 `gh`），`gh` 命令加 `-R {owner}/{repo}`（GitHub.com 的 path）。缺工具时用 `contribbot_tools` 查看当前开启的组。

适用场景：
- **#3**: fork + 二开（如 plane/feature-dev）
- **#5**: fork + 二开 + 跨栈

## 前置

- 核实管理主体完整 `{platform, instance, path}`，工具调用显式传完整对象；
  已确认会话项目可以沿用，无法定位时再问用户。
- `parent.status=confirmed`，且有需要评估的二开分支。当前远端提交比较工具
  只支持 GitHub.com，其他平台说明限制。

## 与 daily-sync 的关系

`contribbot:daily-sync` 负责拉取和初步分流。`contribbot:fork-triage` 对**非噪音的 pending commits** 做深入的二开影响评估。

典型工作流：`contribbot:daily-sync` → `contribbot:fork-triage`。

## 步骤

### 1. 获取上下文

调用 `repo_config`（repo）确认是 fork 模式。
如果不是 fork 模式，提示此 skill 仅适用于 fork 项目。

调用 `upstream_list`（repo）获取 fork source 的追踪状态。

### 2. 查看 Pending Commits

从 `upstream_list` 结果中识别 pending commits。

如果没有 pending commits，提示"没有待处理的上游变更"并结束。

### 3. 逐条评估

先获取证据：

1. 对每条 pending commit 调用 `commit_detail`（`repo={parent.repository 完整对象}`、`ref={sha}`），读取 changed files 和 patch。
   github 组，默认关闭；未开启时用 `gh api repos/{parent owner}/{parent repo}/commits/{sha}`。
2. 调用 `compare_refs`（`repo={管理主体完整对象}`、`base={默认分支}`、`head={二开分支}`），确认二开分支实际修改过哪些文件。
   github 组，默认关闭；未开启时用 `gh api repos/{owner}/{repo}/compare/{base}...{head}`。
3. 将上游 commit 与二开分支的 changed files 交叉比较，再判断相关性和冲突风险。

如果 GitHub 没有返回 patch，或二开分支名称不明确，应将结论标为“观察/证据不足”，不能猜测无冲突。

对每条 pending commit，从三个维度评估：

| 维度 | 问题 | 判断依据 |
|------|------|---------|
| **相关性** | 影响我们使用/修改的代码吗？ | commit 涉及的文件路径、模块 |
| **冲突风险** | 和二开分支有潜在冲突吗？ | 是否修改了我们也改过的文件/逻辑 |
| **价值** | 我们需要这个变更吗？ | bug fix 通常需要，新 feature 看情况 |

### 4. 分类建议

| 分类 | 含义 | 建议动作 |
|------|------|---------|
| **必须同步** | bug fix 或安全修复，影响我们的代码 | cherry-pick，优先处理 |
| **建议同步** | 有价值的改进，无冲突风险 | cherry-pick，正常排期 |
| **观察** | 可能相关但需要更多上下文 | 记为 todo，后续评估 |
| **跳过** | 不影响二开分支 | skip |

### 5. 执行标记

根据用户确认的分类，调用 `upstream_daily_act`：

- **必须同步** → action=issue，同时调用 `issue_create`（auto_todo=true）创建 tracking issue
- **建议同步** → action=todo 或 action=issue
- **观察** → action=todo
- **跳过** → action=skip

### 6. 输出报告

```
## Fork Triage Report — {repo}

**Fork Source**: {fork_source_repo}
**Pending Commits 评估**: {total} 条

### 评估结果
| Commit | 消息 | 分类 | 动作 | 理由 |
|--------|------|------|------|------|
| {sha7} | {message} | 必须同步 | issue #{n} | {理由} |
| {sha7} | {message} | 跳过 | skip | {理由} |

### 摘要
| 分类 | 数量 |
|------|------|
| 必须同步 | {n} |
| 建议同步 | {n} |
| 观察 | {n} |
| 跳过 | {n} |

### 下一步
- {列出需要优先处理的 cherry-pick 任务}
```
