import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { stringify } from 'yaml'
import { projectAttention, todoAttention } from '../dist/attention/attention.js'
import { createWorkflow, transitionWorkflow } from '../dist/execution/workflow.js'
import { KnowledgeProposalStore } from '../dist/knowledge/proposals.js'
import { PatrolStore } from '../dist/patrol/store.js'
import { projectDirectory, repositoryDigest } from '../dist/repository/ref.js'
import { UpstreamStore } from '../dist/upstream/store.js'

// Local app API design §4.4: needs_you vs waiting, from local data only.

const repository = { platform: 'github', instance: 'https://github.com', path: 'octo/alpha' }
const upstream = { platform: 'github', instance: 'https://github.com', path: 'vendor/lib' }
const digest = repositoryDigest(repository)
const sha = 'a'.repeat(64)
const candidate = { digest: sha, root: 'root', git_dir: 'git', common_dir: 'git' }
const send = (state, command) => transitionWorkflow(state, { request_id: `r-${state.revision}`, expected_revision: state.revision, command })

function plan(deliverables) {
  return {
    goal: 'Ship', completion_scope: 'task', remaining_scope: [], non_goals: [], scope: ['.'], risk: 'normal',
    steps: [{ id: 'build', title: 'Build', scope: ['.'], depends_on: [], acceptance_ids: ['manual'] }],
    acceptance: [{ id: 'manual', description: 'User accepts', required: true, independent: false, kind: 'manual' }],
    ...(deliverables ? { deliverables } : {}),
  }
}

function attempt(deliverables) {
  let state = send(createWorkflow(), { action: 'propose_plan', plan_id: 'plan', plan: plan(deliverables) })
  state = send(state, { action: 'confirm_plan', plan_id: 'plan', digest: state.plans[0].digest, confirmation: 'user:ok' })
  return send(state, { action: 'start_attempt', attempt_id: 'attempt', owner: 'owner',
    workspace: { repo: repository, root: 'root', git_dir: 'git', common_dir: 'git', baseline: sha } })
}

function todo(workflow, extra = {}) {
  return {
    id: 't-1', ref: 'ship', title: 'Ship it', type: 'feature', status: 'active', difficulty: null, pr: null, branch: null,
    claimed_items: null, created: '2026-12-01', updated: '2026-12-01',
    executions: [{ id: 'e-1', goal: 'Ship', phase: 'execute', next: 'Continue', blocked_on: null, evidence: [],
      opened_at: '2026-12-01T00:00:00Z', closed_at: null, outcome: null, outcome_note: '', workflow }],
    ...extra,
  }
}

const types = items => items.map(item => item.type).sort()

test('a running operation is waiting on its actor, never under needs_you', () => {
  const state = send(attempt(), { action: 'begin_operation', operation_id: 'op', kind: 'write', actor: 'codex',
    delegated: false, step_id: 'build', scope: ['.'], purpose: 'Implement the parser' })
  const result = todoAttention(todo(state), digest, 'alpha')
  assert.deepEqual(result.needs_you, [])
  assert.equal(result.waiting.length, 1)
  assert.equal(result.waiting[0].type, 'execution_running')
  assert.equal(result.waiting[0].waiting_on, 'codex')
  assert.equal(result.waiting[0].reason, 'Implement the parser')
  assert.deepEqual(result.waiting[0].target, { kind: 'todo', digest, todo_id: 't-1' })
})

test('an operation in an unknown state needs the user', () => {
  let state = send(attempt(), { action: 'begin_operation', operation_id: 'op', kind: 'write', actor: 'codex',
    delegated: false, step_id: 'build', scope: ['.'], purpose: 'Implement the parser' })
  state = send(state, { action: 'mark_unknown', operation_id: 'op', reason: 'Lost the process' })
  const result = todoAttention(todo(state), digest, 'alpha')
  assert.deepEqual(types(result.needs_you), ['execution_needs_help'])
  assert.deepEqual(result.waiting, [])
})

test('a blocked latest check needs the user', () => {
  let state = send(attempt(), { action: 'yield', actor: 'owner', candidate, observed_operations: [], note: 'Ready' })
  state = send(state, { action: 'begin_check', operation_id: 'check', acceptance_id: 'manual', actor: 'owner', candidate })
  state = send(state, { action: 'complete_check', operation_id: 'check', after: candidate, outcome: 'blocked',
    source: 'user', receipt: 'user:blocked', summary: 'Needs a design decision', process_stopped: true })
  const result = todoAttention(todo(state), digest, 'alpha')
  assert.deepEqual(types(result.needs_you), ['execution_needs_help'])
  assert.match(result.needs_you[0].summary, /Needs a design decision/)
})

test('an unsettled stop request needs the user; a settled pause does not', () => {
  const state = send(attempt(), { action: 'request_control', control_id: 'stop', kind: 'cancel', decision: 'user:stop', note: 'Stop' })
  assert.deepEqual(types(todoAttention(todo(state), digest, 'alpha').needs_you), ['execution_control_pending'])
  let paused = send(attempt(), { action: 'yield', actor: 'owner', candidate, observed_operations: [], note: 'Ready' })
  paused = send(paused, { action: 'request_control', control_id: 'pause', kind: 'pause', decision: 'user:pause', note: 'Later' })
  paused = send(paused, { action: 'settle_pause', control_id: 'pause', actor: 'owner', candidate, verification: sha })
  assert.deepEqual(todoAttention(todo(paused), digest, 'alpha').needs_you, [])
})

test('a required merge of a linked PR is waiting on reviewers', () => {
  const deliverables = [{ id: 'pr', description: 'Merged PR', required: true, acceptance_ids: ['manual'],
    target: { kind: 'remote_pull', repo: repository, number: 7, base: 'main', endpoint: 'merged', allow_draft: false, scope: ['.'] } }]
  const state = attempt(deliverables)
  assert.deepEqual(todoAttention(todo(state), digest, 'alpha').waiting, [])
  const linked = todoAttention(todo(state, { pull_requests: [{ repo: repository, number: 7 }] }), digest, 'alpha')
  assert.deepEqual(types(linked.waiting), ['delivery_awaiting_merge'])
  assert.ok(linked.waiting[0].waiting_on && linked.waiting[0].reason)
  const submitted = structuredClone(deliverables)
  submitted[0].target.endpoint = 'submitted'
  assert.deepEqual(todoAttention(todo(attempt(submitted), { pull_requests: [{ repo: repository, number: 7 }] }), digest, 'alpha').waiting, [])
})

test('finished Todos and Todos without a managed execution bring nothing', () => {
  const state = send(attempt(), { action: 'request_control', control_id: 'stop', kind: 'cancel', decision: 'user:stop', note: 'Stop' })
  assert.deepEqual(todoAttention(todo(state, { status: 'done' }), digest, 'alpha'), { needs_you: [], waiting: [] })
  assert.deepEqual(todoAttention(todo(undefined), digest, 'alpha'), { needs_you: [], waiting: [] })
})

function project(t, tracking = { status: 'pending' }) {
  const root = mkdtempSync(join(tmpdir(), 'core-attention-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = projectDirectory(repository, root)
  mkdirSync(directory, { recursive: true })
  const config = { schema_version: 3, repository, lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking }
  writeFileSync(join(directory, 'config.yaml'), stringify(config))
  return { directory, config }
}

test('project attention covers tracking, upstream PRs, knowledge proposals and patrol', t => {
  const { directory, config } = project(t)
  assert.deepEqual(projectAttention(directory, config).needs_you.map(item => item.type), ['tracking_pending'])

  const store = new UpstreamStore(directory)
  store.addVersion(upstream, 'v2.0.0', [{ title: 'New API', type: 'feature' }, { title: 'Docs', type: 'chore' }])
  store.updateVersionItem(upstream, 'v2.0.0', 0, { status: 'pr_submitted', pr: 12 })
  new KnowledgeProposalStore(directory).add({ repo: repository, target: 'testing', action: 'create', source_type: 'manual',
    source_ref: null, title: 'How to test', rationale: 'Seen twice', proposed_content: '# Testing\n' })
  new PatrolStore(directory).writeRun({ runId: 'run-1', report: '# r\n', snapshot: {}, analysis: {}, trace: [], run: { status: 'partial' }, actions: [] })

  const result = projectAttention(directory, config)
  assert.deepEqual(types(result.needs_you), ['knowledge_proposal_pending', 'patrol_failed', 'tracking_pending'])
  assert.deepEqual(types(result.waiting), ['upstream_pr_submitted'])
  assert.match(result.waiting[0].waiting_on, /vendor\/lib/)
  assert.match(result.waiting[0].reason, /#12/)
  assert.deepEqual(result.problems, [])
  for (const item of result.waiting) assert.ok(item.waiting_on.trim() && item.reason.trim())

  new PatrolStore(directory).writeRun({ runId: 'run-2', report: '# r\n', snapshot: {}, analysis: {}, trace: [], run: { status: 'awaiting_confirmation' }, actions: [] })
  assert.ok(types(projectAttention(directory, config).needs_you).includes('patrol_awaiting_confirmation'))
  new PatrolStore(directory).writeRun({ runId: 'run-3', report: '# r\n', snapshot: {}, analysis: {}, trace: [], run: { status: 'succeeded' }, actions: [] })
  assert.ok(!types(projectAttention(directory, config).needs_you).some(type => type.startsWith('patrol_')))
})

test('unreadable files become problems without hiding the rest of the project', t => {
  const { directory, config } = project(t, { status: 'none' })
  writeFileSync(join(directory, 'todos.yaml'), 'todos: [{status: pr_submitted}]')
  writeFileSync(join(directory, 'upstream.yaml'), 'not: [valid')
  mkdirSync(join(directory, 'patrol'))
  writeFileSync(join(directory, 'patrol', 'latest.json'), '{"run_id": "../escape"}')
  new KnowledgeProposalStore(directory).add({ repo: repository, target: 'testing', action: 'create', source_type: 'manual',
    source_ref: null, title: 'How to test', rationale: 'Seen twice', proposed_content: '# Testing\n' })
  const result = projectAttention(directory, config)
  assert.deepEqual(result.problems.map(item => item.code).sort(), ['patrol_data_unreadable', 'todo_data_unreadable', 'upstream_data_unreadable'])
  assert.deepEqual(types(result.needs_you), ['knowledge_proposal_pending', 'patrol_failed'])
})
