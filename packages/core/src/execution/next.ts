import type { WorkflowOperation, WorkflowState } from './contracts.js'
import { activeControl, completionCoverage, controlIsPaused, unresolvedOperations } from './workflow.js'
import { currentTodoExecution, isTerminalTodo, type TodoExecution, type TodoItem } from '../todo/records.js'

// Todo workflow next steps, batch 1 (docs/plans/2026-09-24-todo-workflow-next-steps.md §4.2):
// a suggested next action derived from stored state only. It is not another state, not an
// authorization, and never claims the workspace was observed. Every suggestion names the
// records it was derived from; the historical `execution.next` text is kept apart.

export const NEXT_ACTIONS = [
  'recover_pending',
  'activate',
  'propose_plan',
  'settle_control',
  'resume_or_stay_paused',
  'recover_operation',
  'wait_for_operation',
  'adopt_operation',
  'reconcile_closure',
  'confirm_plan',
  'bind_workspace',
  'implement',
  'run_checks',
  'fix_failed_checks',
  'resolve_blocked_checks',
  'ask_completion_decision',
  'none',
] as const
export type NextAction = typeof NEXT_ACTIONS[number]

export interface NextSource {
  kind: 'todo' | 'execution' | 'control' | 'operation' | 'closing' | 'plan' | 'attempt' | 'yield' | 'check'
    | 'remote_effect' | 'pending_transition'
  id: string
  at: string | null
}

/**
 * Pending work recorded outside the workflow (an unresolved GitHub request, a half-finished
 * restore). The caller reads these from their own stores; they come before every other step.
 */
export interface NextPending {
  kind: 'remote_effect' | 'pending_transition'
  id: string
  at: string | null
  summary: string
}

export interface SuggestNextOptions {
  /** The execution to project; defaults to the open one. */
  execution?: TodoExecution
  pending?: NextPending[]
}

export interface NextSuggestion {
  action: NextAction
  reason: string
  /** Records the suggestion was derived from. */
  sources: NextSource[]
  /** Decisions only the user can make before or at this step. */
  needs_user: string[]
  workflow_revision: number | null
  /** The projection reads stored records only; it never looked at the files. */
  workspace_observation: 'not_observed'
  /** The free-text `next` the execution recorded, shown apart and never treated as a command. */
  recorded_next: string | null
}

function suggestion(
  action: NextAction, reason: string, sources: NextSource[], execution: TodoExecution | undefined, needsUser: string[] = [],
): NextSuggestion {
  return {
    action, reason, sources, needs_user: needsUser,
    workflow_revision: execution?.workflow?.revision ?? null,
    workspace_observation: 'not_observed',
    recorded_next: execution?.next ? execution.next : null,
  }
}

const operationSource = (operation: WorkflowOperation): NextSource => ({ kind: 'operation', id: operation.id, at: operation.started_at })

/** Latest check per acceptance criterion for the current plan, attempt and epoch. */
function currentChecks(workflow: WorkflowState) {
  const latest = new Map<string, WorkflowState['checks'][number]>()
  for (const check of workflow.checks) {
    if (check.plan_id !== workflow.plan_id || check.attempt_id !== workflow.attempt_id || check.epoch !== workflow.epoch) continue
    const previous = latest.get(check.acceptance_id)
    if (!previous || previous.recorded_at <= check.recorded_at) latest.set(check.acceptance_id, check)
  }
  return latest
}

export function suggestNext(todo: TodoItem, options: SuggestNextOptions = {}): NextSuggestion {
  const execution = options.execution ?? currentTodoExecution(todo)
  const todoSource: NextSource = { kind: 'todo', id: todo.id ?? todo.ref ?? todo.title, at: todo.updated }
  const pending = [...(options.pending ?? [])]
  if (todo.pending_transition) {
    pending.unshift({ kind: 'pending_transition', id: todo.pending_transition, at: todo.updated,
      summary: `Reconcile the pending ${todo.pending_transition}.` })
  }
  if (pending.length) {
    return suggestion('recover_pending',
      `Recover what is already pending before anything else: ${pending.map(item => item.summary).join(' ')} Never redispatch an uncertain request.`,
      pending.map(item => ({ kind: item.kind, id: item.id, at: item.at })), execution)
  }
  if (isTerminalTodo(todo)) {
    return suggestion('none', `The Todo is ${todo.status}; reopening it is a separate explicit decision.`, [todoSource], execution)
  }
  if (!execution || execution.closed_at !== null) {
    return suggestion('activate', 'There is no open execution. Activate the Todo before planning or working on it.', [todoSource], execution)
  }
  const executionSource: NextSource = { kind: 'execution', id: execution.id, at: execution.opened_at }
  const workflow = execution.workflow
  if (!workflow) {
    return suggestion('propose_plan',
      'The execution is not managed. For tracked development work, propose a versioned plan (goal, scope, acceptance, deliverables) and record the user\'s confirmation before changing files.',
      [executionSource], execution, ['Confirm the plan before implementation starts.'])
  }

  const control = activeControl(workflow)
  if (control) {
    const source: NextSource = { kind: 'control', id: control.id, at: control.at }
    if (controlIsPaused(workflow)) {
      return suggestion('resume_or_stay_paused',
        `Paused by ${control.id}. Nothing runs until the user explicitly continues through the local continue action.`,
        [source], execution, ['Continue the work, or leave it paused.'])
    }
    return suggestion('settle_control',
      `A ${control.kind} request (${control.id}) is not settled. Stop new assignments, account for running operations, then settle it.`,
      [source, ...unresolvedOperations(workflow).map(operationSource)], execution)
  }

  const unresolved = unresolvedOperations(workflow)
  const unknown = unresolved.filter(operation => operation.status === 'unknown')
  if (unknown.length) {
    return suggestion('recover_operation',
      `The outcome of ${unknown.map(operation => operation.id).join(', ')} is unknown. Recover the original result before any other assignment; never replay it.`,
      unknown.map(operationSource), execution, ['Decide how to reconcile if the original result cannot be recovered.'])
  }
  const returned = unresolved.filter(operation => operation.status === 'returned')
  if (returned.length) {
    return suggestion('adopt_operation',
      `${returned.map(operation => operation.id).join(', ')} returned and waits to be accepted or rejected.`,
      returned.map(operationSource), execution)
  }
  if (unresolved.length) {
    return suggestion('wait_for_operation',
      `${unresolved.map(operation => `${operation.id} (${operation.purpose})`).join(', ')} is still running; wait for it and account for its result.`,
      unresolved.map(operationSource), execution)
  }

  if (workflow.closing_id) {
    const closing = workflow.closings.find(item => item.intent.id === workflow.closing_id)
    return suggestion('reconcile_closure',
      `Closure ${workflow.closing_id} is ${closing?.state ?? 'pending'}. Finish or reconcile it before other work.`,
      [{ kind: 'closing', id: workflow.closing_id, at: closing?.at ?? null }], execution)
  }
  if (workflow.closure) {
    return suggestion('none', `The managed execution was closed (${workflow.closure.mode}).`,
      [{ kind: 'closing', id: workflow.closure.id, at: workflow.closure.at }], execution)
  }

  const plan = workflow.plans.find(item => item.id === workflow.plan_id)
  if (!plan) {
    return suggestion('propose_plan', 'No plan has been proposed yet.', [executionSource], execution,
      ['Confirm the plan before implementation starts.'])
  }
  const planSource: NextSource = { kind: 'plan', id: plan.id, at: plan.confirmation?.at ?? null }
  if (!plan.confirmation) {
    return suggestion('confirm_plan', `Plan ${plan.id} is proposed but not confirmed. Show it to the user and record their confirmation.`,
      [planSource], execution, ['Confirm, change or reject the plan.'])
  }
  const attempt = workflow.attempts.find(item => item.id === workflow.attempt_id)
  if (!attempt) {
    return suggestion('bind_workspace', `Plan ${plan.id} is confirmed. Bind the local repository to start an attempt.`, [planSource], execution)
  }
  const attemptSource: NextSource = { kind: 'attempt', id: attempt.id, at: attempt.started_at }
  if (!workflow.yield) {
    return suggestion('implement',
      `Work on plan ${plan.id} in attempt ${attempt.id}; yield the candidate when the planned steps are done.`,
      [planSource, attemptSource], execution)
  }

  const yieldSource: NextSource = { kind: 'yield', id: workflow.yield.candidate.digest, at: workflow.yield.at }
  const checks = currentChecks(workflow)
  const required = plan.content.acceptance.filter(criterion => criterion.required)
  const checkSource = (id: string): NextSource[] => {
    const check = checks.get(id)
    return check ? [{ kind: 'check', id: check.operation_id, at: check.recorded_at }] : []
  }
  const outcome = (id: string) => {
    const check = checks.get(id)
    return check && check.candidate.digest === workflow.yield!.candidate.digest ? check.outcome : null
  }
  const blocked = required.filter(criterion => outcome(criterion.id) === 'blocked')
  if (blocked.length) {
    return suggestion('resolve_blocked_checks',
      `Checks are blocked: ${blocked.map(criterion => criterion.id).join(', ')}.`,
      [yieldSource, ...blocked.flatMap(criterion => checkSource(criterion.id))], execution,
      ['Decide how to unblock the listed checks.'])
  }
  const failed = required.filter(criterion => ['failed', 'stale'].includes(outcome(criterion.id) ?? ''))
  if (failed.length) {
    return suggestion('fix_failed_checks',
      `Checks failed or went stale on the current candidate: ${failed.map(criterion => criterion.id).join(', ')}. Fix them and check again.`,
      [yieldSource, ...failed.flatMap(criterion => checkSource(criterion.id))], execution)
  }
  const missing = required.filter(criterion => outcome(criterion.id) !== 'passed')
  if (missing.length) {
    const manual = missing.filter(criterion => criterion.kind === 'manual').map(criterion => criterion.id)
    return suggestion('run_checks',
      `The current candidate has no passing result for: ${missing.map(criterion => criterion.id).join(', ')}. Reuse results that are still valid; run only what is missing.`,
      [yieldSource, ...missing.flatMap(criterion => checkSource(criterion.id))], execution,
      manual.length ? [`Give a real judgement for the manual criteria: ${manual.join(', ')}.`] : [])
  }
  const coverage = completionCoverage(workflow)
  return suggestion('ask_completion_decision',
    coverage.scope_allows_task_completion
      ? 'Every required check passed on the current candidate. Summarize the results and actual gaps, and ask for the completion decision.'
      : 'Every required check passed, but this plan covers a stage only. Summarize it and agree on the next stage; do not complete the whole Todo.',
    [yieldSource, ...required.flatMap(criterion => checkSource(criterion.id))], execution,
    ['Decide whether the work is done.'])
}
