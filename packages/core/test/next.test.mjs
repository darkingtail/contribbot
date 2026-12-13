import assert from 'node:assert/strict'
import test from 'node:test'
import { suggestNext } from '../dist/execution/next.js'
import { createWorkflow, transitionWorkflow } from '../dist/execution/workflow.js'

// Todo workflow next steps §4.2: a sourced suggestion projected from stored records only.

const repository = { platform: 'github', instance: 'https://github.com', path: 'octo/alpha' }
const sha = 'a'.repeat(64)
const candidate = { digest: sha, root: 'root', git_dir: 'git', common_dir: 'git' }
const send = (state, command) => transitionWorkflow(state, { request_id: `r-${state.revision}`, expected_revision: state.revision, command })

const plan = {
  goal: 'Ship', completion_scope: 'task', remaining_scope: [], non_goals: [], scope: ['.'], risk: 'normal',
  steps: [{ id: 'build', title: 'Build', scope: ['.'], depends_on: [], acceptance_ids: ['tests', 'look'] }],
  acceptance: [
    { id: 'tests', description: 'Code reviewed', required: true, independent: false, kind: 'review' },
    { id: 'look', description: 'User looks at the page', required: true, independent: false, kind: 'manual' },
  ],
}

const proposed = () => send(createWorkflow(), { action: 'propose_plan', plan_id: 'plan', plan })
const confirmed = () => {
  const state = proposed()
  return send(state, { action: 'confirm_plan', plan_id: 'plan', digest: state.plans[0].digest, confirmation: 'user:ok' })
}
const attempted = () => send(confirmed(), { action: 'start_attempt', attempt_id: 'attempt', owner: 'owner',
  workspace: { repo: repository, root: 'root', git_dir: 'git', common_dir: 'git', baseline: sha } })
const yielded = () => send(attempted(), { action: 'yield', actor: 'owner', candidate, observed_operations: [], note: 'Ready' })

function check(state, acceptance, outcome, id = `check-${acceptance}`) {
  state = send(state, { action: 'begin_check', operation_id: id, acceptance_id: acceptance, actor: 'owner', candidate })
  return send(state, { action: 'complete_check', operation_id: id, after: candidate, outcome,
    source: acceptance === 'tests' ? 'host_report' : 'user', receipt: `user:${outcome}`, summary: `${acceptance} ${outcome}`, process_stopped: true })
}

function todo(workflow, extra = {}) {
  return {
    id: 't-1', ref: 'ship', title: 'Ship it', type: 'feature', status: 'active', difficulty: null, pr: null, branch: null,
    claimed_items: null, created: '2026-12-01', updated: '2026-12-01',
    executions: [{ id: 'e-1', goal: 'Ship', phase: 'execute', next: 'Write the parser', blocked_on: null, evidence: [],
      opened_at: '2026-12-01T00:00:00Z', closed_at: null, outcome: null, outcome_note: '', ...(workflow ? { workflow } : {}) }],
    ...extra,
  }
}

const kinds = result => result.sources.map(source => `${source.kind}:${source.id}`)

test('terminal and unopened Todos', () => {
  assert.equal(suggestNext(todo(undefined, { status: 'done' })).action, 'none')
  const idle = suggestNext(todo(undefined, { status: 'backlog', executions: [] }))
  assert.equal(idle.action, 'activate')
  assert.deepEqual(kinds(idle), ['todo:t-1'])
  assert.equal(idle.workflow_revision, null)
})

test('an unmanaged execution is routed to a plan, and its free-text next stays apart', () => {
  const result = suggestNext(todo())
  assert.equal(result.action, 'propose_plan')
  assert.equal(result.recorded_next, 'Write the parser')
  assert.equal(result.workspace_observation, 'not_observed')
  assert.equal(result.needs_user.length, 1)
  assert.deepEqual(kinds(result), ['execution:e-1'])
})

test('plan, workspace and implementation steps in order', () => {
  const unconfirmed = suggestNext(todo(proposed()))
  assert.equal(unconfirmed.action, 'confirm_plan')
  assert.deepEqual(kinds(unconfirmed), ['plan:plan'])
  assert.equal(suggestNext(todo(confirmed())).action, 'bind_workspace')
  const working = suggestNext(todo(attempted()))
  assert.equal(working.action, 'implement')
  assert.deepEqual(kinds(working), ['plan:plan', 'attempt:attempt'])
  assert.equal(working.workflow_revision, attempted().revision)
})

test('operations come before the plan: running waits, unknown is recovered', () => {
  let state = send(attempted(), { action: 'begin_operation', operation_id: 'op', kind: 'write', actor: 'codex',
    delegated: false, step_id: 'build', scope: ['.'], purpose: 'Implement the parser' })
  const running = suggestNext(todo(state))
  assert.equal(running.action, 'wait_for_operation')
  assert.deepEqual(kinds(running), ['operation:op'])
  state = send(state, { action: 'mark_unknown', operation_id: 'op', reason: 'Lost the process' })
  const unknown = suggestNext(todo(state))
  assert.equal(unknown.action, 'recover_operation')
  assert.match(unknown.reason, /never replay/)
})

test('checks on the current candidate decide between running, fixing, unblocking and asking', () => {
  const missing = suggestNext(todo(yielded()))
  assert.equal(missing.action, 'run_checks')
  assert.match(missing.needs_user[0], /look/)
  assert.ok(kinds(missing).includes(`yield:${sha}`))

  const partly = check(yielded(), 'tests', 'passed')
  const onlyManual = suggestNext(todo(partly))
  assert.equal(onlyManual.action, 'run_checks')
  assert.match(onlyManual.reason, /look/)
  assert.doesNotMatch(onlyManual.reason, /tests/)

  assert.equal(suggestNext(todo(check(partly, 'look', 'failed'))).action, 'fix_failed_checks')
  const blocked = suggestNext(todo(check(partly, 'look', 'blocked')))
  assert.equal(blocked.action, 'resolve_blocked_checks')
  assert.ok(kinds(blocked).includes('check:check-look'))

  const done = suggestNext(todo(check(partly, 'look', 'passed')))
  assert.equal(done.action, 'ask_completion_decision')
  assert.deepEqual(kinds(done), [`yield:${sha}`, 'check:check-tests', 'check:check-look'])
})

test('a later passed check replaces an earlier failure for the same criterion', () => {
  let state = check(yielded(), 'tests', 'failed', 'first')
  state = check(state, 'tests', 'passed', 'second')
  state = check(state, 'look', 'passed')
  assert.equal(suggestNext(todo(state)).action, 'ask_completion_decision')
})

test('control requests stop everything else', () => {
  const cancel = send(attempted(), { action: 'request_control', control_id: 'stop', kind: 'cancel', decision: 'user:stop', note: 'Stop' })
  const pending = suggestNext(todo(cancel))
  assert.equal(pending.action, 'settle_control')
  assert.deepEqual(kinds(pending), ['control:stop'])

  let paused = send(yielded(), { action: 'request_control', control_id: 'pause', kind: 'pause', decision: 'user:pause', note: 'Later' })
  paused = send(paused, { action: 'settle_pause', control_id: 'pause', actor: 'owner', candidate, verification: sha })
  const result = suggestNext(todo(paused))
  assert.equal(result.action, 'resume_or_stay_paused')
  assert.equal(result.needs_user.length, 1)
})

test('a reserved closure must be finished before any other step', () => {
  let state = check(check(yielded(), 'tests', 'passed'), 'look', 'passed')
  state = send(state, { action: 'reserve_closure', intent: {
    id: 'close', mode: 'verified', decision: 'user:done', note: 'Done', acknowledged_gaps: [], target: { kind: 'local' },
  } })
  const result = suggestNext(todo(state))
  assert.equal(result.action, 'reconcile_closure')
  assert.deepEqual(kinds(result), ['closing:close'])
})

test('pending requests outside the workflow come first, even ahead of a stop', () => {
  const cancel = send(attempted(), { action: 'request_control', control_id: 'stop', kind: 'cancel', decision: 'user:stop', note: 'Stop' })
  const result = suggestNext(todo(cancel), { pending: [
    { kind: 'remote_effect', id: 'fx-1', at: '2026-12-01T00:00:00Z', summary: 'Issue comment fx-1 is pending.' },
  ] })
  assert.equal(result.action, 'recover_pending')
  assert.deepEqual(kinds(result), ['remote_effect:fx-1'])
  const restore = suggestNext(todo(undefined, { status: 'done', pending_transition: 'restore' }))
  assert.equal(restore.action, 'recover_pending')
  assert.deepEqual(kinds(restore), ['pending_transition:restore'])
})

test('an explicit closed execution is not treated as open work', () => {
  const item = todo(attempted())
  item.executions[0].closed_at = '2026-12-02T00:00:00Z'
  assert.equal(suggestNext(item, { execution: item.executions[0] }).action, 'activate')
})
