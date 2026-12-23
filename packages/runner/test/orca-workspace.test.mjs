import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { localMachine } from 'contribbot-agent-runtime'
import { createWorkflow, transitionWorkflow } from 'contribbot-core/execution/workflow'
import { projectDirectory } from 'contribbot-core/repository/ref'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cli = join(packageRoot, 'dist/cli.js')
const repo = { platform: 'github', instance: 'https://github.com', path: 'fixture/bridge' }
const todoId = 't-bridge'
const executionId = 'e-bridge'
// The orca command is found on PATH, which on Windows needs an .exe; 1.0 targets macOS.
const options = { skip: process.platform === 'win32' }

const planInput = goal => ({
  goal, completion_scope: 'task', remaining_scope: [], non_goals: [], scope: ['src'], risk: 'normal',
  steps: [{ id: 's1', title: 'Do it', scope: ['src'], depends_on: [], acceptance_ids: ['a1'] }],
  acceptance: [{ id: 'a1', description: 'Works', required: true, kind: 'review', independent: false }],
})

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contribbot-orca-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [bin, orca, repository, dataRoot] = ['bin', 'orca', 'repo with \'quote', 'data'].map(name => join(root, name))
  for (const path of [bin, orca, repository]) mkdirSync(path)
  copyFileSync(join(packageRoot, 'test/fixtures/fake-orca.mjs'), join(bin, 'orca'))
  writeFileSync(join(bin, 'package.json'), '{"type":"module"}')
  chmodSync(join(bin, 'orca'), 0o755)
  const git = (...args) => execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repository, 'a.txt'), 'a\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  git('remote', 'add', 'origin', 'https://github.com/fixture/bridge.git')

  const directory = projectDirectory(repo, dataRoot)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'config.yaml'), JSON.stringify({
    schema_version: 3, repository: repo, lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
  }))
  let workflow = createWorkflow()
  let requests = 0
  const saveTodo = () => writeFileSync(join(directory, 'todos.yaml'), JSON.stringify({ todos: [{
    id: todoId, ref: null, title: 'Bridge', type: 'feature', status: 'active', difficulty: null, pr: null,
    created: '2026-12-22', updated: '2026-12-22',
    executions: [{ id: executionId, opened_at: '2026-12-22T00:00:00.000Z', closed_at: null, outcome: null, outcome_note: '',
      goal: 'Bridge', phase: 'understand', next: 'Plan', blocked_on: null, evidence: [], workflow }],
  }] }))
  const apply = command => {
    workflow = transitionWorkflow(workflow, { request_id: `r${++requests}`, expected_revision: workflow.revision, command })
    saveTodo()
  }
  const f = {
    root, repository, directory, git, apply,
    digest: () => workflow.plans.at(-1)?.digest ?? 'b'.repeat(64),
    propose: (id = 'p1', goal = 'Bridge') => apply({ action: 'propose_plan', plan_id: id, plan: planInput(goal) }),
    confirm: () => apply({ action: 'confirm_plan', plan_id: workflow.plan_id, digest: workflow.plans.at(-1).digest, confirmation: 'user: ok' }),
    state: () => JSON.parse(readFileSync(join(orca, 'state.json'), 'utf8')),
    set: change => writeFileSync(join(orca, 'state.json'), JSON.stringify({ ...f.state(), ...change })),
    calls: name => (existsSync(join(orca, 'calls.log')) ? readFileSync(join(orca, 'calls.log'), 'utf8').trim().split('\n') : [])
      .map(line => JSON.parse(line)).filter(call => !name || call.command === name),
    record: () => JSON.parse(readFileSync(join(directory, 'workspace-launch', `${executionId}.json`), 'utf8')),
    run(action, input = {}, env = {}) {
      const request = join(root, 'request.json')
      writeFileSync(request, JSON.stringify({ repo, todo_id: todoId, execution_id: executionId, ...input }))
      const result = spawnSync(process.execPath, [cli, 'workspace', action, '--request', request, '--data-root', dataRoot], {
        encoding: 'utf8', env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_ORCA: orca, ...env },
      })
      assert.equal(result.stderr, '')
      assert.doesNotMatch(result.stdout, /"runner_error"/)
      const output = JSON.parse(result.stdout)
      assert.equal(result.status, output.error ? 1 : 0)
      return output
    },
    prepare: (input = {}, env) => f.run('prepare', { plan_digest: f.digest(), repository, base: 'main', agent: 'agent-a', ...input }, env),
    start: (input = {}) => f.run('start', { decision: 'user: start it', ...input }),
    /** What contribbot-exec bind records; the runner may not import the MCP package. */
    bind(request, change = {}) {
      const at = (...args) => realpathSync(resolve(request.workspace, execFileSync('git', ['-C', request.workspace, 'rev-parse', ...args], { encoding: 'utf8' }).trim()))
      apply({ action: 'start_attempt', attempt_id: request.attempt_id, owner: request.owner, workspace: {
        repo, root: request.workspace, git_dir: at('--absolute-git-dir'), common_dir: at('--git-common-dir'),
        baseline: 'a'.repeat(64), machine: localMachine(), ...change,
      } })
    },
  }
  writeFileSync(join(orca, 'state.json'), JSON.stringify({
    reachable: true, runtimeId: 'rt-1', repos: [repository], installed: ['agent-a', 'agent-b'], worktrees: [], agents: [], operations: {}, faults: {},
  }))
  saveTodo()
  return f
}

function ready(t) {
  const f = fixture(t)
  f.propose()
  f.confirm()
  return f
}

function bound(t) {
  const f = ready(t)
  f.bind(f.prepare().bind_request)
  return f
}

test('prepare never calls Orca unless the latest exact plan is confirmed and work is allowed', options, t => {
  const f = fixture(t)
  assert.equal(f.prepare({ plan_digest: 'b'.repeat(64) }).error.code, 'not_allowed')
  f.propose()
  assert.match(f.prepare().error.message, /not confirmed/)
  f.confirm()
  assert.match(f.prepare({ plan_digest: 'b'.repeat(64) }).error.message, /digest/)
  assert.match(f.prepare({ todo_id: 'other' }).error.message, /Todo id/)
  f.propose('p2', 'Newer')
  assert.match(f.prepare().error.message, /not confirmed/)
  f.confirm()
  f.apply({ action: 'request_control', control_id: 'c1', kind: 'pause', decision: 'user: wait', note: 'wait' })
  assert.match(f.prepare().error.message, /pause requested/)
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(join(f.directory, 'workspace-launch')), false)
})

test('prepare refuses a wrong repository or base before calling Orca', options, t => {
  const f = ready(t)
  assert.equal(f.prepare({ base: 'missing' }).error.code, 'invalid_base')
  f.git('remote', 'set-url', 'origin', 'https://github.com/fixture/other.git')
  assert.equal(f.prepare().error.code, 'invalid_repository')
  assert.deepEqual(f.calls(), [])
})

test('prepare explains missing Orca prerequisites and creates or registers nothing', options, t => {
  const f = ready(t)
  f.set({ reachable: false })
  assert.equal(f.prepare().error.code, 'orca_unavailable')
  f.set({ reachable: true, repos: [] })
  const unregistered = f.prepare().error
  assert.equal(unregistered.code, 'repository_not_registered')
  const shown = execFileSync('sh', ['-c', unregistered.register_command.replace(/^orca/, 'printf "%s\\n"')], { encoding: 'utf8' })
  assert.equal(shown.split('\n')[3], f.repository)
  f.set({ repos: [f.repository] })
  assert.deepEqual(f.prepare({ agent: 'agent-x' }).error.installed, ['agent-a', 'agent-b'])
  assert.equal(f.calls('worktree create').length, 0)
  assert.equal(f.calls('repo add').length, 0)
  assert.equal(existsSync(join(f.directory, 'workspace-launch')), false)
})

test('prepare, bind and start give one worktree and one agent with the confirmed context', options, t => {
  const f = ready(t)
  writeFileSync(join(f.repository, 'b.txt'), 'local only\n')
  f.git('add', '.')
  f.git('commit', '-q', '-m', 'not pushed')
  const prepared = f.prepare({}, { ORCA_ENVIRONMENT: 'remote-server' })
  assert.equal(prepared.result, 'created')
  assert.equal(existsSync(join(prepared.worktree, 'b.txt')), true)
  assert.match(prepared.permission_notice, /跳过权限确认/)
  assert.equal(f.state().agents.length, 0)
  const [create] = f.calls('worktree create')
  assert.equal(create.remote, null)
  assert.equal(create.argv.includes('--agent'), false)
  assert.equal(create.argv[create.argv.indexOf('--setup') + 1], 'skip')
  // A repeated prepare returns the same worktree and the same bind request.
  assert.deepEqual({ ...f.prepare(), result: 'created' }, prepared)

  assert.match(f.start().error.message, /bind/)
  f.bind(prepared.bind_request)
  assert.equal(f.prepare().error.code, 'already_bound')
  const unconfirmed = f.run('start').error
  assert.equal(unconfirmed.code, 'confirmation_required')
  assert.equal(unconfirmed.permission_notice, prepared.permission_notice)
  assert.equal(f.calls('agent launch').length, 0)

  assert.equal(f.start().result, 'started')
  const [launch] = f.calls('agent launch')
  const prompt = launch.argv[launch.argv.indexOf('--prompt') + 1]
  for (const expected of [todoId, executionId, f.digest(), prepared.bind_request.owner]) assert.ok(prompt.includes(expected))
  assert.equal(prompt.includes('Do it'), false, 'plan content must not be in process arguments')
  assert.equal(f.record().start.decision, 'user: start it')
  assert.equal(f.start().result, 'already_started')
  assert.equal(f.calls('agent launch').length, 1)

  const before = readFileSync(join(f.directory, 'todos.yaml'), 'utf8')
  f.set({ agents: f.state().agents.map(item => ({ ...item, state: 'done' })) })
  assert.deepEqual(f.run('status').agents, [{ agent: 'agent-a', state: 'done' }])
  assert.equal(readFileSync(join(f.directory, 'todos.yaml'), 'utf8'), before)
  assert.equal(f.state().worktrees.length, 1)
})

test('a lost create reply is recovered by marker without a second worktree', options, t => {
  const f = ready(t)
  f.set({ faults: { 'worktree create': 'lost', 'worktree list': 'lost' } })
  assert.equal(f.prepare().error.code, 'orca_unavailable')
  assert.equal(f.record().stage, 'creating')
  assert.equal(f.prepare({ base: 'HEAD' }).error.code, 'launch_conflict')
  const recovered = f.prepare()
  assert.equal(recovered.result, 'recovered')
  assert.equal(f.calls('worktree create').length, 1)
  assert.equal(f.state().worktrees.length, 1)
})

test('an unfinished checkout is not handed to bind', options, t => {
  const f = ready(t)
  f.set({ faults: { 'worktree create': 'lost', 'worktree list': 'lost' } })
  f.prepare()
  const file = join(f.state().worktrees[0].path, 'a.txt')
  rmSync(file)
  assert.equal(f.prepare().error.code, 'worktree_not_ready')
  writeFileSync(file, 'a\n')
  assert.equal(f.prepare().result, 'recovered')
})

test('a launch that cannot be found stops until the user abandons exactly that launch', options, t => {
  const f = ready(t)
  f.set({ faults: { 'worktree create': 'lost' }, lostBeforeEffect: true })
  const unknown = f.prepare().error
  assert.equal(unknown.code, 'launch_unknown')
  assert.equal(f.prepare().error.code, 'launch_unknown')
  assert.equal(f.calls('worktree create').length, 1)
  assert.equal(f.prepare({ abandon: { id: 'other', decision: 'user: none' } }).error.code, 'invalid_abandon')
  f.set({ truncated: true })
  assert.equal(f.prepare().error.code, 'launch_ambiguous')
  f.set({ truncated: false })
  const again = f.prepare({ abandon: { id: unknown.launch_id, decision: 'user: none was created' } })
  assert.equal(again.result, 'created')
  assert.notEqual(again.launch_id, unknown.launch_id)
  assert.equal(f.record().abandoned[0].id, unknown.launch_id)
})

test('several matching worktrees stop the launch', options, t => {
  const f = ready(t)
  f.set({ faults: { 'worktree create': 'lost', 'worktree list': 'lost' } })
  f.prepare()
  const [row] = f.state().worktrees
  f.set({ worktrees: [row, { ...row, path: `${row.path}-2` }] })
  const error = f.prepare().error
  assert.equal(error.code, 'launch_ambiguous')
  assert.equal(error.worktrees.length, 2)
  assert.equal(f.calls('worktree create').length, 1)
})

test('only refusals known to have no effect allow a fresh create', options, t => {
  const f = ready(t)
  f.set({ faults: { 'worktree create': 'repo_not_found' } })
  assert.equal(f.prepare().error.code, 'create_refused')
  f.set({ faults: { 'worktree create': 'runtime_unavailable' } })
  assert.equal(f.prepare().error.code, 'launch_unknown')
  assert.equal(f.prepare().error.code, 'launch_unknown')
  assert.equal(f.calls('worktree create').length, 2)
})

test('start refuses another worktree, owner, machine, plan or a stop request', options, t => {
  for (const [change, pattern] of [
    [(f, request) => f.bind({ ...request, workspace: f.repository }), /not the prepared worktree/],
    [(f, request) => f.bind({ ...request, owner: 'someone' }), /owner/],
    [(f, request) => f.bind(request, { machine: { hostname: 'elsewhere', platform: 'x' } }), /another machine/],
    [(f, request) => { f.bind(request); f.propose('p2', 'Newer'); f.confirm() }, /plan changed/],
    [(f, request) => { f.bind(request); f.apply({ action: 'request_control', control_id: 'c1', kind: 'cancel', decision: 'user: stop', note: 'stop' }) }, /cancel requested/],
  ]) {
    const f = ready(t)
    change(f, f.prepare().bind_request)
    assert.match(f.start().error.message, pattern)
    assert.equal(f.calls('agent launch').length, 0)
  }
})

test('a plan confirmed after bind reuses the worktree with a new attempt', options, t => {
  const f = ready(t)
  const first = f.prepare()
  f.bind(first.bind_request)
  f.propose('p2', 'Newer')
  f.confirm()
  const second = f.prepare()
  assert.equal(second.worktree, first.worktree)
  assert.notEqual(second.bind_request.attempt_id, first.bind_request.attempt_id)
  f.bind(second.bind_request)
  assert.equal(f.start().result, 'started')
  assert.equal(f.state().worktrees.length, 1)
})

test('a lost start reply is replayed with the same operation id, leaving one agent', options, t => {
  const f = bound(t)
  f.set({ faults: { 'agent launch': 'lost' } })
  assert.equal(f.start().error.code, 'start_unknown')
  assert.equal(f.record().stage, 'starting')
  assert.equal(f.start({ decision: 'user: again' }).result, 'started')
  const ids = f.calls('agent launch').map(call => call.argv[call.argv.indexOf('--retry-launch') + 1])
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1])
  assert.match(ids[0], /^\d{13}-[a-f0-9]{32}$/)
  assert.equal(f.state().agents.length, 1)
})

test('after an Orca restart an unknown start is looked up, never replayed', options, t => {
  const f = bound(t)
  f.set({ faults: { 'agent launch': 'lost' } })
  f.start()
  f.set({ runtimeId: 'rt-2' })
  assert.equal(f.start().result, 'recovered')

  const g = bound(t)
  g.set({ faults: { 'agent launch': 'lost' }, lostBeforeEffect: true })
  g.start()
  g.set({ runtimeId: 'rt-2' })
  const unknown = g.start().error
  assert.equal(unknown.code, 'start_unknown')
  assert.equal(g.calls('agent launch').length, 1)
  assert.equal(g.start({ abandon: { id: unknown.operation_id, decision: 'user: no agent there' } }).result, 'started')
  assert.equal(g.state().agents.length, 1)
})

test('start refuses a worktree that already has an agent', options, t => {
  const f = bound(t)
  f.set({ agents: [{ worktree: f.record().worktree, agent: 'agent-b', state: 'working' }] })
  assert.equal(f.start().error.code, 'agent_present')
  assert.equal(f.calls('agent launch').length, 0)
})
