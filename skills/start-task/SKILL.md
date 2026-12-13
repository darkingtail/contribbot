---
name: contribbot:start-task
description: "开始一个任务：进入项目上下文、选择 todo、激活并查看详情。触发词：'start task'、'开始任务'、'开工'。"
metadata:
  author: darkingtail
  version: "3.0.0"
  argument-hint: <repository> [todo item]
  tool-groups: "project todo execution delivery"
  optional-tool-groups: "github knowledge"
---

# Start Task — 开始任务

通过 MCP 工具进入项目上下文，选择并激活一个 todo，了解完整背景后开始工作。

> 工具组：需要 `project`、`todo`、`execution`、`delivery`（默认开启）。可选 `github`（默认关闭）：下文用到该组工具的步骤，未开启时改用宿主自己的 GitHub 能力（例如 `gh`），`gh` 命令加 `-R {owner}/{repo}`（GitHub.com 的 path）。可选 `knowledge`（默认关闭）：未开启时跳过相关步骤并说明。缺工具时用 `contribbot_tools` 查看当前开启的组。

## 前置

- 使用已确认会话项目，或从用户线索核实完整 `{platform, instance, path}`；
  每次仓库范围工具都显式传该对象。无法确定目标时再问用户。
- 可选提供 `item`（Todo 列表全局编号、完整 ref、精确标题或标题关键词）。

## 步骤

### 1. 进入项目上下文

并行调用：
- `repo_config` — 获取项目模式（repo）
- `project_dashboard` — 项目全貌（repo）。github 组，默认关闭；未开启时用 `gh issue list`、`gh pr list` 了解概况
- `todo_list` — 当前 todos（repo）

如果是 fork 模式，提醒用户是否需要先同步 fork：
→ 是：调用 `sync_fork`（repo）

### 2. 选择 Todo

- 如果用户指定了 `item`：按列表全局编号、完整 ref、精确标题或标题关键词匹配；优先使用完整 ref
- 如果未指定：根据优先级推荐（backlog > idea，有 ref 的优先）

### 3. 激活 Todo

先调用 `project_guidance`（repo）读取项目规范文档和本地 Knowledge。

分支命名依据按以下优先级处理：

1. 项目规范文档（如 `AGENTS.md`、`CLAUDE.md`、`CONTRIBUTING.md` 或仓库中明确的开发文档）
2. contribbot Knowledge
3. 最近实际使用的分支样本（如当前宿主能够提供）
4. 默认命名规则

如果规范文档没有说明分支命名，不要声称已经读取到规范；可以使用默认命名并明确标注依据。

调用 `todo_activate`，参数：`repo`、`item`、`branch`（建议的分支名，如无法判断可省略使用默认值）。

工具会自动：
- 更新 status 为 active
- 创建或恢复该 Todo 当前唯一的执行记录
- 拉取关联 issue 详情 + 评论总结
- 评估难度
- 记录分支名（不自动创建远程分支）

activate 之后先调用 `todo_context` 读取 `next_suggestion`：它给出建议动作、原因、
来源记录（Todo/execution、计划、操作、检查）和需要用户决定的事项。它只是从存储记录
派生的建议，不是授权；`workspace_observation=not_observed` 表示没有看过当前文件。
`recorded_next` 是历史文本，与建议分开展示，不当作命令。

按场景分流：

| 场景 | 做什么 | 备注 |
| --- | --- | --- |
| 已有 managed workflow | 用 `todo_context`（需要修复派生文档时 `mode=resume`）恢复精确方案、execution 和操作状态，转入 [版本化执行流程](../todo/references/execution.md) | 不重新生成方案覆盖原确认 |
| 新的被跟踪开发任务（默认） | 用 `todo_plan` 提出目标、范围、验收、交付，记录用户真实确认，再绑定工作区实施 | 计划确认不是结果验收 |
| 只要求设计 | 只交付设计 | Todo 存在不授权写业务代码 |
| 已有非受管执行，要继续开发 | 展示实际记录与限制，确认本次范围后进入受管计划 | 不事后补造先前过程，不批量迁移旧数据 |
| `todo_plan` 或本地执行入口不可用 | 说明缺失点与修复步骤 | 不静默改走 legacy 后声称全过程受管 |

进入受管计划前，读取宿主提供的本地 `contribbot:todo` Skill，按其“执行入口发现”
核对执行助手；开发态使用该 Skill 自带源码入口，不只查 PATH 或 uv。
验收按任务的实际结果选择命令检查、内容审阅或用户判断；不默认给每项任务
添加“用户再看一遍测试结果”的人工项。确有体验或报告解读要求时保留人工验收，
高风险独立审阅不因此省略；方案确认不等于结果验收或任务完成决定。
`todo_update(note=...)`
只写记录，不替代结构化计划确认或验收。

以下大纲、note 和 progress 流程仅用于用户明确选择不受管的任务，或沿用已有
legacy 记录的任务，不自动迁移历史记录。activate 完成后，基于 issue 内容（body + 评论 + 标签）
生成实现方案**大纲**，展示给用户：

```
## 实现方案（草案）

### 问题分析
...

### 实现思路
...

### 关键改动点
...

### 注意事项
...
```

等待用户反馈：
- **确认** → 调用 `todo_update(note=实现方案)` 写入文档，并调用 `todo_progress(phase=execute, next=第一个可执行步骤)` 更新恢复游标，告知已写入 + 文档路径
- **调整** → 根据用户意见修改后再确认
- **跳过** → 不写入，用户后续自己补充

### 4. 领取工作项（issue-linked todo）

如果 `todo_activate` 返回的 issue 内容中包含可领取的工作项（子任务、表格行、职责范围等任意形式）：

1. 从 issue 内容中识别所有可领取的工作项
2. 列出清单，让用户选择要领取的
3. 用户选择后，调用 `todo_claim`，参数：`repo`、`item`、`items`（选中的工作项描述）

工具会自动：
- 在 GitHub issue 上发布评论（模板可配置）
- 本地记录领取的工作项
- 自动将 todo 状态升为 active

如果 issue 没有可领取的工作项，跳过此步。

### 5. 查看详情

调用 `todo_detail`，参数：`repo`、`item`。

返回实现记录 + PR review 状态（如有关联 PR）。
同时返回当前执行的 Phase、Next、阻塞项、Evidence 和历史执行。这里的 Next 是历史记录；
派生的下一步建议以 `todo_context` 的 `next_suggestion` 为准。

### 6. 总结

输出任务启动摘要：

```
## Task Ready — {repo}

**Todo**: #{ref} {title}
**类型**: {type}
**难度**: {difficulty}
**关联 Issue**: #{ref}

### 背景
{issue 摘要 + 评论要点}

### 建议方案
{基于 issue 内容和项目上下文的实现建议}

### 相关资源
- Issue: {工具核实的可点击地址；非 GitHub.com 不拼 GitHub URL}
- 实现记录: {工具返回的 v3 项目目录中的实际文件路径}
```

### 7. 沉淀可复用知识（可选，需要 knowledge 组）

knowledge 组默认关闭。未开启时跳过本步：告诉用户发现了哪些值得沉淀的内容，以及开启方法（`contribbot_tools` 会列出），不写入。

如果在调查/激活过程中发现了**可复用的项目知识**（架构约定、CI 行为、调试技巧、维护者偏好等），
不要直接 `knowledge_write` 静默写入，而是提案待审：

调用 `knowledge_propose_update`，参数：
- `repo`、`target`（知识条目名）、`action`（create/append/revise）
- `source_type: todo`、`source_ref`（todo 的 ref）
- `title`、`rationale`（为什么值得沉淀）、`proposed_content`（完整 markdown）

提示用户提案已创建（返回 `kp-N`），待 review 后用 `knowledge_apply_update` 应用。
