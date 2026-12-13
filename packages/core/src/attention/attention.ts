import { basename } from 'node:path'
import { activeControl, controlIsPaused } from '../execution/workflow.js'
import type { WorkflowState } from '../execution/contracts.js'
import { KnowledgeProposalStore } from '../knowledge/proposals.js'
import { PatrolStore } from '../patrol/store.js'
import type { RepoConfigData } from '../repository/config.js'
import { repositoryDisplay, repositoryIdentityKey } from '../repository/ref.js'
import { readTodoItems } from '../todo/file-read.js'
import { currentTodoExecution, isTerminalTodo, type TodoItem } from '../todo/records.js'
import { UpstreamStore } from '../upstream/store.js'

// Local app API design §4.4: what needs the user, and what is waiting on someone else, worked
// out from local data only (core never talks to GitHub). Items waiting on others are never
// listed under needs_you, and every waiting item says who it waits on and why.

export const NEEDS_YOU_TYPES = [
  'tracking_pending',
  'execution_needs_help',
  'execution_control_pending',
  'knowledge_proposal_pending',
  'patrol_failed',
  'patrol_awaiting_confirmation',
  'data_problem',
] as const
export type NeedsYouType = typeof NEEDS_YOU_TYPES[number]

export const WAITING_TYPES = ['upstream_pr_submitted', 'delivery_awaiting_merge', 'execution_running'] as const
export type WaitingType = typeof WAITING_TYPES[number]

export type AttentionTarget =
  | { kind: 'project' | 'upstream' | 'knowledge' | 'patrol', digest: string }
  | { kind: 'todo', digest: string, todo_id: string }

export interface AttentionItem<T extends string = NeedsYouType> {
  type: T
  digest: string
  repository: string
  /** When it happened, if the data records it. */
  at: string | null
  summary: string
  target: AttentionTarget
}

export interface WaitingItem extends AttentionItem<WaitingType> {
  waiting_on: string
  reason: string
}

export interface AttentionProblem {
  code: 'todo_data_unreadable' | 'upstream_data_unreadable' | 'knowledge_data_unreadable' | 'patrol_data_unreadable'
  message: string
}

export interface ProjectAttention {
  needs_you: AttentionItem[]
  waiting: WaitingItem[]
  problems: AttentionProblem[]
}

const PATROL_FAILED = new Set(['failed', 'partial'])

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function latestChecks(workflow: WorkflowState) {
  const latest = new Map<string, WorkflowState['checks'][number]>()
  for (const check of workflow.checks) {
    if (check.plan_id !== workflow.plan_id || check.attempt_id !== workflow.attempt_id || check.epoch !== workflow.epoch) continue
    const previous = latest.get(check.acceptance_id)
    if (!previous || previous.recorded_at <= check.recorded_at) latest.set(check.acceptance_id, check)
  }
  return [...latest.values()]
}

/** Attention items of one Todo's open managed execution. */
export function todoAttention(todo: TodoItem, digest: string, repository: string): Pick<ProjectAttention, 'needs_you' | 'waiting'> {
  const result: Pick<ProjectAttention, 'needs_you' | 'waiting'> = { needs_you: [], waiting: [] }
  const workflow = currentTodoExecution(todo)?.workflow
  if (!todo.id || isTerminalTodo(todo) || !workflow || workflow.closure) return result
  const target: AttentionTarget = { kind: 'todo', digest, todo_id: todo.id }
  const base = { digest, repository, target }

  const control = activeControl(workflow)
  if (control && !(control.kind === 'pause' && controlIsPaused(workflow))) {
    result.needs_you.push({
      ...base, type: 'execution_control_pending', at: control.at,
      summary: `${todo.title}: the ${control.kind} request has not been settled yet.`,
    })
  }

  for (const operation of workflow.operations) {
    const observed = operation.delegation?.observation?.status
    if (operation.status === 'unknown' || (operation.status === 'running' && observed === 'unknown')) {
      result.needs_you.push({
        ...base, type: 'execution_needs_help', at: operation.uncertain_at ?? operation.delegation?.uncertain_at ?? operation.started_at,
        summary: `${todo.title}: the state of "${operation.purpose}" is unknown and needs checking.`,
      })
    }
    else if (operation.status === 'running') {
      const host = operation.delegation?.host
      result.waiting.push({
        ...base, type: 'execution_running', at: operation.started_at,
        summary: `${todo.title}: "${operation.purpose}" is running.`,
        waiting_on: host ? `${host.provider} task ${host.task_id}` : operation.actor,
        reason: operation.purpose,
      })
    }
  }

  for (const check of latestChecks(workflow)) {
    if (check.outcome !== 'blocked') continue
    result.needs_you.push({
      ...base, type: 'execution_needs_help', at: check.recorded_at,
      summary: `${todo.title}: check ${check.acceptance_id} is blocked: ${check.summary}`,
    })
  }

  const plan = workflow.plans.find(item => item.id === workflow.plan_id)
  if (plan?.confirmation) {
    for (const deliverable of plan.content.deliverables ?? []) {
      const pull = deliverable.target
      if (!deliverable.required || pull.kind !== 'remote_pull' || pull.endpoint !== 'merged') continue
      const linked = (todo.pull_requests ?? []).some(item =>
        item.number === pull.number && repositoryIdentityKey(item.repo) === repositoryIdentityKey(pull.repo))
      if (!linked) continue
      result.waiting.push({
        ...base, type: 'delivery_awaiting_merge', at: null,
        summary: `${todo.title}: the plan requires ${repositoryDisplay(pull.repo)}#${pull.number} to be merged.`,
        waiting_on: `reviewers of ${repositoryDisplay(pull.repo)}`,
        reason: `PR #${pull.number} is linked but this Todo is not closed; whether it is merged is checked when the Todo is closed.`,
      })
    }
  }
  return result
}

/**
 * Attention for one stored project. Each data file is read on its own; a file that cannot be
 * read becomes a problem and the rest of the project is still reported.
 */
export function projectAttention(directory: string, config: RepoConfigData): ProjectAttention {
  const digest = basename(directory)
  const repository = repositoryDisplay(config.repository)
  const result: ProjectAttention = { needs_you: [], waiting: [], problems: [] }

  if (config.tracking.status === 'pending') {
    result.needs_you.push({
      type: 'tracking_pending', digest, repository, at: null, target: { kind: 'project', digest },
      summary: 'Choose which upstream sources this project tracks, or that it tracks none.',
    })
  }

  try {
    for (const todo of readTodoItems(directory)) {
      const items = todoAttention(todo, digest, repository)
      result.needs_you.push(...items.needs_you)
      result.waiting.push(...items.waiting)
    }
  }
  catch (error) { result.problems.push({ code: 'todo_data_unreadable', message: message(error) }) }

  try {
    for (const source of new UpstreamStore(directory).snapshot()) {
      const display = repositoryDisplay(source.repository)
      for (const version of source.versions) {
        for (const item of version.items) {
          if (item.status !== 'pr_submitted') continue
          result.waiting.push({
            type: 'upstream_pr_submitted', digest, repository, at: null, target: { kind: 'upstream', digest },
            summary: `${version.version}: ${item.title}`,
            waiting_on: `maintainers of ${display}`,
            reason: item.pr === null ? 'A PR was submitted for this upstream change.' : `PR #${item.pr} was submitted for this upstream change.`,
          })
        }
      }
    }
  }
  catch (error) { result.problems.push({ code: 'upstream_data_unreadable', message: message(error) }) }

  try {
    const pending = new KnowledgeProposalStore(directory).listByStatus('pending')
    if (pending.length) {
      result.needs_you.push({
        type: 'knowledge_proposal_pending', digest, repository,
        at: pending.map(item => item.last_observed_at ?? item.created_at).sort().at(-1) ?? null,
        target: { kind: 'knowledge', digest },
        summary: `${pending.length} knowledge proposal${pending.length === 1 ? '' : 's'} waiting for review.`,
      })
    }
  }
  catch (error) { result.problems.push({ code: 'knowledge_data_unreadable', message: message(error) }) }

  try {
    const latest = new PatrolStore(directory).readLatest()
    const run = latest.runId ? ` ${latest.runId}` : ''
    if (PATROL_FAILED.has(latest.status)) {
      result.needs_you.push({
        type: 'patrol_failed', digest, repository, at: latest.recordedAt, target: { kind: 'patrol', digest },
        summary: `The latest patrol run${run} ended as ${latest.status}.`,
      })
    }
    else if (latest.status === 'awaiting_confirmation') {
      result.needs_you.push({
        type: 'patrol_awaiting_confirmation', digest, repository, at: latest.recordedAt, target: { kind: 'patrol', digest },
        summary: `The latest patrol run${run} is waiting for your confirmation.`,
      })
    }
  }
  catch (error) {
    result.problems.push({ code: 'patrol_data_unreadable', message: message(error) })
    result.needs_you.push({
      type: 'patrol_failed', digest, repository, at: null, target: { kind: 'patrol', digest },
      summary: `The latest patrol record cannot be read: ${message(error)}`,
    })
  }
  return result
}
