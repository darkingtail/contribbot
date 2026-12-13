import { completeLocalTodo, deleteLocalTodo, planTodoAdd, TodoAdder, type TodoAddOutcome } from 'contribbot-core/todo/service'
import { getIssue } from '../../clients/github.js'
import { TodoStore } from '../../storage/todo-store.js'
import { currentTodoExecution } from '../../storage/todo-store.js'
import type { TodoItem } from '../../storage/todo-store.js'
import { TODO_STATUSES, validateEnum } from '../../enums.js'
import type { TodoType } from '../../enums.js'
import { resolveRepo } from '../../utils/resolve-repo.js'
import type { RepositoryInput, RepositoryRef } from 'contribbot-core/repository/ref'
import { difficultyEmoji } from '../../utils/format.js'
import { detectTypeFromLabels } from '../../utils/github-helpers.js'
import { closeManagedWithReadback } from '../../execution/closure.js'
import type { ClosureRequest } from '../../execution/closure.js'
import { formatTodoPullLinks } from 'contribbot-core/todo/pulls'
export { archiveTodos as todoArchive } from './todo-lifecycle.js'

export type TodoCompletion = Omit<ClosureRequest, 'directory' | 'todo_id' | 'target'>

function refLink(ref: string | null, repository: RepositoryRef): string {
  if (!ref) return '—'
  if (ref.startsWith('#') && repository.platform === 'github' && repository.instance === 'https://github.com') {
    const num = ref.slice(1)
    return `[${ref}](https://github.com/${repository.path}/issues/${num})`
  }
  return ref
}

export async function todoList(repo?: RepositoryInput, status?: string): Promise<string> {
  if (status !== undefined) validateEnum(TODO_STATUSES, status, 'status')
  const { owner, name, repository, directory } = await resolveRepo(repo)
  const store = new TodoStore(directory)
  const allTodos = store.listForDisplay()
  const supportsGithubLinks = repository.platform === 'github' && repository.instance === 'https://github.com'
  const formatPulls = (todo: TodoItem): string => {
    if (supportsGithubLinks) return formatTodoPullLinks(todo, repository)
    const explicit = formatTodoPullLinks({ ...todo, pr: null }, repository)
    const implicit = todo.pr === null ? '' : `#${todo.pr} (implicit PR unavailable)`
    return [explicit === '—' ? '' : explicit, implicit].filter(Boolean).join(', ') || '—'
  }

  if (allTodos.length === 0) {
    return `## Todos — ${owner}/${name}\n\n_No todos yet. Use \`todo_add\` to create one._`
  }

  // Filter by status if specified
  const todos = status
    ? allTodos.filter(t => t.status === status)
    : allTodos

  const displayIndexes = new Map(allTodos.map((todo, index) => [todo, index + 1]))

  if (todos.length === 0) {
    return `## Todos — ${owner}/${name}\n\n_No todos with status "${status}"._`
  }

  const active = todos
    .filter(t => t.status === 'active')

  const backlogIdeas = todos
    .filter(t => t.status === 'idea' || t.status === 'backlog')

  const done = todos
    .filter(t => t.status === 'done')
  const paused = todos.filter(t => t.status === 'paused')
  const cancelled = todos.filter(t => t.status === 'cancelled')

  const lines: string[] = [
    `## Todos — ${owner}/${name}`,
    '',
    `> ${active.length} active · ${backlogIdeas.filter(t => t.status === 'backlog').length} backlog · ${backlogIdeas.filter(t => t.status === 'idea').length} idea · ${paused.length} paused · ${done.length} done · ${cancelled.length} cancelled`,
    '',
  ]

  // Active table
  if (active.length > 0) {
    lines.push('### Active')
    lines.push('| # | Ref | Type | Title | Difficulty | Status | Branch | PR | Note |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
    active.forEach((t) => {
      const branch = t.branch ? `\`${t.branch}\`` : '—'
      const execution = currentTodoExecution(t)
      const note = execution ? `${execution.phase}: ${execution.next}` : 'No open execution'
      lines.push(`| ${displayIndexes.get(t)} | ${refLink(t.ref, repository)} | ${t.type} | ${t.title} | ${difficultyEmoji(t.difficulty)} | ${t.status} | ${branch} | ${formatPulls(t)} | ${note} |`)
    })
    lines.push('')
  }

  // Backlog & Ideas table
  if (backlogIdeas.length > 0) {
    lines.push('### Backlog & Ideas')
    lines.push('| # | Ref | Type | Title | Status | PR | Note |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    backlogIdeas.forEach((t) => {
      lines.push(`| ${displayIndexes.get(t)} | ${refLink(t.ref, repository)} | ${t.type} | ${t.title} | ${t.status} | ${formatPulls(t)} | ${t.executions.length} execution(s) |`)
    })
    lines.push('')
  }

  // Done table
  if (done.length > 0) {
    lines.push('### Done')
    lines.push('| # | Ref | Type | Title | Difficulty | PR | Note |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    done.forEach((t) => {
      lines.push(`| ${displayIndexes.get(t)} | ${refLink(t.ref, repository)} | ${t.type} | ${t.title} | ${difficultyEmoji(t.difficulty)} | ${formatPulls(t)} | Completed, not archived; ${t.executions.length} execution(s) |`)
    })
    lines.push('')
  }
  for (const [title, items, note] of [
    ['Paused', paused, 'Paused, not finished; explicit local continuation required'],
    ['Cancelled', cancelled, 'Cancelled, not archived; reopen explicitly before new work'],
  ] as const) {
    if (!items.length) continue
    lines.push(`### ${title}`, '| # | Ref | Type | Title | PR | Note |', '| --- | --- | --- | --- | --- | --- |')
    for (const t of items) lines.push(`| ${displayIndexes.get(t)} | ${refLink(t.ref, repository)} | ${t.type} | ${t.title} | ${formatPulls(t)} | ${note}; ${t.executions.length} execution(s) |`)
    lines.push('')
  }

  return lines.join('\n')
}

/**
 * With `requestId`, one creation request converges on one Todo however often it is retried
 * (batch 2 of docs/plans/2026-09-24-todo-workflow-next-steps.md): same input returns the
 * original Todo, different input is a conflict, an interrupted create is finished with the
 * reserved Todo ID, and a Todo deleted since is reported instead of being created again.
 */
function addedLine(todo: TodoItem): string {
  return `**${todo.title}** (${todo.type}${todo.ref ? `, ref: ${todo.ref}` : ''})`
}

function formatAdd(result: TodoAddOutcome): string {
  switch (result.outcome) {
    case 'created':
      return `Added todo: ${addedLine(result.todo)} · Todo ID: \`${result.todo.id}\`${result.request_id ? ` · request \`${result.request_id}\`` : ''}`
    case 'completed_interrupted':
      return `Added todo: ${addedLine(result.todo)} · Todo ID: \`${result.todo.id}\` · completed the interrupted request \`${result.request_id}\``
    case 'already_added':
      return `Already added by request \`${result.request_id}\`: ${addedLine(result.todo)} · Todo ID: \`${result.todo.id}\`${result.archived ? ' · archived since' : ''}. Nothing new was created.`
    case 'request_deleted':
      return `The request \`${result.request_id}\` already created Todo \`${result.todo_id}\`, which has since been deleted. Nothing was created; use a new request_id to add it again.`
    case 'exists':
      return `Todo already exists: **${result.todo.title}** (${result.todo.type}, ref: ${result.todo.ref})`
  }
}

/** Local steps live in contribbot-core (TodoAdder); this tool adds the GitHub issue lookup and formatting. */
export async function todoAdd(text: string, ref?: string, repo?: RepositoryInput, requestId?: string): Promise<string> {
  const { owner, name, repository, directory: contribDir } = await resolveRepo(repo)
  const plan = planTodoAdd(text, ref)
  if (plan.issue_number !== null && (repository.platform !== 'github' || repository.instance !== 'https://github.com')) {
    throw new Error('Issue-backed Todo creation supports GitHub.com repositories only; no Todo or remote data was changed.')
  }
  const adder = new TodoAdder(contribDir, { text, ...(ref === undefined ? {} : { ref }), ...(requestId === undefined ? {} : { request_id: requestId }) })
  const answered = adder.replay() ?? (plan.ref === null ? undefined : adder.existing(plan.ref))
  if (answered) return formatAdd(answered)

  let title = plan.title
  let type: TodoType = 'chore'
  if (plan.issue_number !== null) {
    try {
      const issue = await getIssue(owner, name, plan.issue_number)
      type = detectTypeFromLabels(issue.labels)
      if ((!ref && title === text) || (ref && !text.trim())) title = issue.title
    }
    catch {
      // GitHub API failed, use defaults
    }
  }
  return formatAdd(adder.commit(plan, title, type))
}

export async function todoDelete(indexOrText: string, repo?: RepositoryInput, force = false): Promise<string> {
  const { directory } = await resolveRepo(repo)
  const deleted = deleteLocalTodo(directory, indexOrText, { force })
  return `Deleted: ~~${deleted.title}~~${deleted.ref ? ` (${deleted.ref})` : ''}`
}

export async function todoDone(indexOrText: string, repo?: RepositoryInput, completion?: TodoCompletion): Promise<string> {
  const { directory: contribDir } = await resolveRepo(repo)
  if (completion) {
    const completed = await closeManagedWithReadback({
      ...completion, directory: contribDir, todo_id: indexOrText, target: { kind: 'local' },
    })
    return `${completed.status === 'done' ? 'Done' : 'Stopped'}: ${completed.title} · ${completed.executions.at(-1)?.workflow?.closure?.mode} · ${'archived' in completed ? 'already archived' : 'not archived'} · Todo ID: \`${completed.id}\``
  }
  const completed = completeLocalTodo(contribDir, indexOrText)
  return `Done: ~~${completed.title}~~${completed.ref ? ` (${completed.ref})` : ''} · ${'archived' in completed ? 'reconciled historical archival' : 'not archived'} · Todo ID: \`${completed.id}\``
}
