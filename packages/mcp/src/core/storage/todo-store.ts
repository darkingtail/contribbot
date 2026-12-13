import { todayDate } from '../utils/format.js'
import { withWorkspaceTransition } from './workspace-occupancy.js'
import { RecordFiles } from 'contribbot-core/todo/record-files'
import { assertRemoteEffectsSettled } from 'contribbot-core/todo/remote-effects'
import { assertNoPendingIssueClose } from 'contribbot-core/todo/issue-close-journal'
import type { AllowedIssueCloseJournal } from 'contribbot-core/todo/issue-close-journal'
import type { WorkflowState } from 'contribbot-core/execution/contracts'
import { workflowRequestSchema } from 'contribbot-core/execution/contracts'
import { activeControl, controlIsPaused, createWorkflow, transitionWorkflow } from 'contribbot-core/execution/workflow'
import { currentTodoExecution } from 'contribbot-core/todo/records'
import { TodoStore as CoreTodoStore } from 'contribbot-core/todo/store'

export { refSortKey } from 'contribbot-core/todo/store'
export { currentTodoExecution, isTerminalTodo } from 'contribbot-core/todo/records'
export type { ArchivedTodoItem, TodoEvidence, TodoExecution, TodoExecutionProgress, TodoItem } from 'contribbot-core/todo/records'
export type { TodoType, TodoStatus, TodoDifficulty } from '../enums.js'

/**
 * The Todo store lives in contribbot-core (package boundary K3) so the local app API writes through
 * the same rules and lock as MCP. Managed-workflow transitions stay here: binding a workspace checks
 * process and directory identity on this machine (workspace-occupancy), which core does not do.
 */
export class TodoStore extends CoreTodoStore {
  applyWorkflow(todoId: string, executionId: string, requestInput: unknown): WorkflowState {
    return this.transaction(() => {
      const request = workflowRequestSchema.parse(requestInput)
      const todos = this.list()
      const todo = todos.find(item => item.id === todoId)
      if (!todo) throw new Error(`Todo not found: ${todoId}.`)
      this.assertNotPendingArchival(todo)
      if (todo.pending_transition) throw new Error('Reconcile pending Todo restoration first.')
      const execution = currentTodoExecution(todo)
      if (!execution || execution.id !== executionId) throw new Error('Todo execution changed or is no longer open.')
      if (!execution.workflow && !['propose_plan', 'request_control'].includes(request.command.action)) {
        throw new Error('Propose a plan to enter managed execution.')
      }
      const before = execution.workflow ?? createWorkflow()
      const next = transitionWorkflow(before, request)
      if (next.revision !== before.revision && [
        'settle_pause', 'resume_control', 'reserve_closure', 'prepare_closure', 'finish_closure', 'relocate_attempt',
      ].includes(request.command.action)) {
        assertRemoteEffectsSettled(this.baseDir, todo.id)
        const command = request.command
        const intent = command.action === 'reserve_closure' ? command.intent
          : (command.action === 'prepare_closure' || command.action === 'finish_closure')
            && before.closing_id === command.closure_id
            ? before.closings.find(closing => closing.intent.id === command.closure_id)?.intent
            : undefined
        let allowed: AllowedIssueCloseJournal | undefined
        // Only the exact managed Issue closure may account for its own retained journal.
        if (intent?.target.kind === 'issue') {
          if (intent.target.repo.platform === 'github' && intent.target.repo.instance === 'https://github.com') {
            allowed = {
              repository: intent.target.repo, issueNumber: intent.target.issue_number, todoId, executionId,
              closureId: intent.id, lifecycleRevision: todo.lifecycle_revision ?? 0,
              commentDigest: intent.target.comment_digest,
            }
          }
        }
        assertNoPendingIssueClose(this.baseDir, todoId, allowed)
      }
      return withWorkspaceTransition({
        directory: this.baseDir, todoId, before, next, command: request.command,
        readStore: directory => new TodoStore(directory).listForOccupancy(),
      }, () => {
        if (next.revision === before.revision) {
          new RecordFiles(this.baseDir).projectWorkflow(todo, true)
          return next
        }
        execution.workflow = next
        execution.phase = next.closure ? 'finish' : !next.attempt_id ? 'understand' : next.yield ? 'check' : 'execute'
        const unknown = next.operations.filter(operation => operation.status === 'unknown')
        execution.blocked_on = unknown.length ? `Unknown operations: ${unknown.map(operation => operation.id).join(', ')}` : null
        execution.next = execution.blocked_on ?? (execution.phase === 'understand'
          ? 'Confirm the exact plan and bind a local workspace.'
          : execution.phase === 'check'
            ? 'Run outstanding acceptance checks against the yielded candidate.'
            : 'Continue the confirmed plan; reconcile returned work before yielding.')
        const plan = next.plans.find(plan => plan.id === next.plan_id)
        if (!next.closure && !execution.blocked_on && next.yield && plan?.content.completion_scope === 'stage') {
          execution.next = `Check this stage without completing the Todo. Remaining goals: ${plan.content.remaining_scope!.join('; ')}`
        }
        if (next.closure) {
          execution.closed_at = next.closure.at
          execution.outcome = next.closure.mode === 'stopped' ? 'abandoned' : 'done'
          execution.outcome_note = `${next.closure.mode}: ${next.closure.note}`
          execution.next = 'Execution closed. Archive only after a separate user decision.'
          todo.status = next.closure.mode === 'stopped' ? 'cancelled' : 'done'
        }
        else todo.status = controlIsPaused(next) ? 'paused' : 'active'
        const control = activeControl(next)
        if (control) {
          execution.blocked_on = `${control.kind} requested: ${control.id}${next.closing_id ? `; pending closure: ${next.closing_id}` : ''}`
          execution.next = controlIsPaused(next)
            ? 'Paused. Continue only after an explicit user decision and local workspace reinspection.'
            : 'Stop requested, not settled. Do not dispatch new work; recover and account for existing operations before settlement.'
        }
        todo.updated = todayDate()
        this.save(todos)
        return next
      })
    })
  }
}
