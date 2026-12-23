import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { localMachine } from 'contribbot-agent-runtime'
import { withTodoLock } from 'contribbot-core'
import { assertDispatchAllowed, unresolvedOperations } from 'contribbot-core/execution/workflow'
import { loadRepoConfig } from 'contribbot-core/repository/config'
import { projectDirectory, repositoryDisplay, repositoryRefSchema, sameRepository } from 'contribbot-core/repository/ref'
import { TodoStore } from 'contribbot-core/todo/store'
import { z } from 'zod'
import { OrcaClient } from './client.js'
import type { OrcaReply } from './client.js'
import { readLaunchRecord, writeLaunchRecord } from './record.js'
import type { LaunchRecord } from './record.js'

// docs/plans/2026-12-22-orca-bridge-design.md: prepare (worktree) -> contribbot-exec bind -> start (agent).
// The project lock is never held while Orca runs.

const text = z.string().trim().min(1).max(4096)
const absolute = z.string().refine(isAbsolute, 'Path must be absolute.')
const identitySchema = z.object({
  repo: repositoryRefSchema, data_root: absolute.optional(), todo_id: text, execution_id: text,
})
/** Gives up an earlier request whose result is unknown. Only after the user confirmed it had no effect. */
const abandonSchema = z.object({ id: text, decision: text }).strict()
const prepareSchema = identitySchema.extend({
  plan_digest: z.string().regex(/^[a-f0-9]{64}$/),
  repository: absolute,
  base: text.refine(value => !value.startsWith('-'), 'Base must be a branch or ref name.'),
  agent: text.refine(value => !value.startsWith('-'), 'Agent must be an Orca agent id.'),
  abandon: abandonSchema.optional(),
}).strict()
const startSchema = identitySchema.extend({ decision: text.optional(), abandon: abandonSchema.optional() }).strict()
const statusSchema = identitySchema.strict()
type Identity = z.infer<typeof identitySchema>

export class WorkspaceError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    this.details = details
  }
}

export const PERMISSION_NOTICE = 'Orca 会以跳过权限确认的方式启动这个 Agent。worktree 只隔开代码目录：'
  + 'Agent 仍能修改电脑上的其他文件、联网和推送，contribbot 只能事后检查 worktree 里的改动。'
  + '只用于用户自己发起、能在 Orca 里看到的会话。如果 Orca 里出现权限确认框，由用户本人处理。'

// Orca answered and did nothing. Every other failure leaves the result unknown.
const NO_EFFECT = new Set(['orca_not_installed', 'repo_not_found', 'invalid_argument'])

function projectFor(input: Identity): string {
  if (input.repo.platform !== 'github' || input.repo.instance !== 'https://github.com') {
    throw new WorkspaceError('unsupported_repository', 'Only github.com repositories can be bound to a managed workspace.')
  }
  const directory = projectDirectory(input.repo, input.data_root)
  const config = loadRepoConfig(directory)
  if (!config || !sameRepository(config.repository, input.repo)) {
    throw new WorkspaceError('project_not_initialized', 'The project is not initialized in this data root.')
  }
  return directory
}

/** The plan gate shared by prepare and start. */
function gate(directory: string, input: Identity) {
  const refuse = (message: string) => new WorkspaceError('not_allowed', message)
  const todo = new TodoStore(directory).resolveItemFromAll(input.todo_id)
  if (!todo || todo.id !== input.todo_id) throw refuse('Exact stable Todo id required.')
  const execution = todo.executions.find(item => item.id === input.execution_id)
  if (!execution) throw refuse('Execution does not belong to this Todo.')
  if (todo.pending_transition) throw refuse(`Reconcile the pending ${todo.pending_transition} first.`)
  const state = execution.workflow
  if (!state || execution.closed_at !== null) throw refuse('An open managed execution with a plan is required. Propose and confirm it with todo_plan.')
  const plan = state.plans.find(item => item.id === state.plan_id)
  if (!plan?.confirmation) throw refuse('The latest plan is not confirmed. Confirm it with todo_plan first.')
  try { assertDispatchAllowed(state) }
  catch (error) { throw refuse(error instanceof Error ? error.message : String(error)) }
  const unresolved = unresolvedOperations(state)
  if (unresolved.length) throw refuse(`Unresolved operations: ${unresolved.map(item => item.id).join(', ')}.`)
  return { state, plan }
}

function prepareGate(directory: string, input: z.infer<typeof prepareSchema>, record: LaunchRecord | null) {
  const { state, plan } = gate(directory, input)
  if (plan.digest !== input.plan_digest) throw new WorkspaceError('not_allowed', 'The confirmed plan digest does not match this request.')
  // A plan confirmed after bind but before start needs a new attempt in the same worktree.
  const rebind = record?.stage === 'created' && state.attempt_id === null
    && state.attempts.every(item => samePath(item.workspace.root, record.worktree!))
  if (state.attempts.length && !rebind) {
    throw new WorkspaceError('already_bound', 'This execution already has a bound workspace. Use workspace start, or relocate it explicitly.')
  }
  return state
}

function git(cwd: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  return execFileSync(process.platform === 'win32' ? 'git.exe' : 'git', args, {
    cwd, env, windowsHide: true, timeout: 60_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

const commonDirectory = (root: string) => realpathSync(resolve(root, git(root, 'rev-parse', '--git-common-dir')))
const commitOf = (root: string, ref: string) => git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)

/** Catches an origin that `bind` would refuse, before a worktree exists. */
function inspectRepository(path: string, input: Identity, base: string) {
  let root: string
  let origin: string
  try {
    root = realpathSync(path)
    if (realpathSync(git(root, 'rev-parse', '--show-toplevel')) !== root) throw new Error('not a root')
    origin = git(root, 'config', '--get', 'remote.origin.url')
  }
  catch { throw new WorkspaceError('invalid_repository', `${path} must be the root of a local Git checkout with an origin.`) }
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)
  if (match?.[1]?.toLowerCase() !== input.repo.path.toLowerCase()) {
    throw new WorkspaceError('invalid_repository', `The origin of ${root} is not ${repositoryDisplay(input.repo)}.`)
  }
  try { return { root, commit: commitOf(root, base) } }
  catch { throw new WorkspaceError('invalid_base', `Base ${base} does not exist in ${root}.`) }
}

function required<T>(reply: OrcaReply<T>, action: string): T {
  if (reply.kind === 'ok') return reply.value
  throw new WorkspaceError('orca_unavailable', `Could not ${action}: ${reply.kind === 'refused' ? `${reply.code} ${reply.message}` : reply.reason}`)
}

function requireRuntime(orca: OrcaClient): string | null {
  const { runtime } = required(orca.status(), 'read the Orca status')
  if (!runtime.reachable) throw new WorkspaceError('orca_unavailable', 'Orca is not running. Ask the user to open it; contribbot does not start it.')
  return runtime.runtimeId ?? null
}

function samePath(left: string, right: string): boolean {
  try { return realpathSync(left) === realpathSync(right) }
  catch { return false }
}

/** Shell quoting for a command shown to the user. */
const quoted = (value: string) => `'${value.replaceAll('\'', '\'\\\'\'')}'`

function verifyWorktree(record: LaunchRecord, path: string): string {
  try {
    const root = realpathSync(path)
    if (realpathSync(git(root, 'rev-parse', '--show-toplevel')) !== root) throw new Error('it is not a worktree root')
    const common = commonDirectory(root)
    if (common !== commonDirectory(record.repository)) throw new Error('it belongs to another repository')
    if (realpathSync(git(root, 'rev-parse', '--absolute-git-dir')) === common) throw new Error('it is the main checkout')
    const head = commitOf(root, 'HEAD')
    // Orca may fetch a remote base before branching, so the base can move after it was recorded.
    if (head !== record.base_commit && head !== commitOf(record.repository, record.base)) throw new Error(`HEAD ${head} is not the base ${record.base}`)
    return root
  }
  catch (error) {
    throw new WorkspaceError('worktree_mismatch', `Worktree ${path} cannot be used: ${error instanceof Error ? error.message : String(error)}. Nothing was deleted.`)
  }
}

/** Saves a change only if no other process moved the record meanwhile. */
function advance(directory: string, before: LaunchRecord, change: Partial<LaunchRecord>): LaunchRecord {
  return withTodoLock(directory, () => {
    const current = readLaunchRecord(directory, before.todo_id, before.execution_id)
    if (!isDeepStrictEqual(current, before)) throw new WorkspaceError('launch_changed', 'Another process changed this launch. Read workspace status and try again.')
    return writeLaunchRecord(directory, { ...before, ...change })
  })
}

const now = () => new Date().toISOString()

function newLaunch(): Pick<LaunchRecord, 'marker' | 'name' | 'owner'> {
  const marker = randomBytes(8).toString('hex')
  return { marker, name: `contribbot-${marker}`, owner: `orca-${marker}` }
}

const isLaunchWorktree = (record: LaunchRecord, row: { path: string, branch: string, comment?: string | null }) =>
  basename(row.path).startsWith(record.name) || row.branch.includes(record.name) || Boolean(row.comment?.includes(record.marker))

/** Finds the worktree of a request whose reply never arrived, or null. It never creates one. */
function findWorktree(orca: OrcaClient, record: LaunchRecord, registered: string): string | null {
  const list = required(orca.worktrees(registered), 'list Orca worktrees')
  const found = list.worktrees.filter(row => isLaunchWorktree(record, row))
  if (found.length > 1 || list.truncated) {
    throw new WorkspaceError('launch_ambiguous', found.length > 1
      ? 'Several worktrees match this launch. Ask the user which one is right; nothing was created or deleted.'
      : 'The Orca worktree list is incomplete, so this launch cannot be accounted for.', { launch_id: record.marker, worktrees: found.map(row => row.path) })
  }
  return found[0]?.path ?? null
}

function recoverWorktree(orca: OrcaClient, record: LaunchRecord, registered: string): string {
  const path = findWorktree(orca, record, registered)
  if (path) {
    const root = verifyWorktree(record, path)
    // Orca may still be checking files out; binding now would record a partial baseline.
    if (git(root, 'status', '--porcelain')) {
      throw new WorkspaceError('worktree_not_ready', `Worktree ${root} was found but is not a clean checkout of its base. Run prepare again later, or ask the user to inspect it.`, { launch_id: record.marker })
    }
    return root
  }
  throw new WorkspaceError('launch_unknown',
    'An earlier request has no known result and no matching worktree is listed; it may still be running. '
    + 'Retry prepare later. Only if the user confirms that nothing was created, pass abandon with this launch_id and their decision.', { launch_id: record.marker, name: record.name })
}

export function prepareWorkspace(raw: unknown, orca = new OrcaClient()): Record<string, unknown> {
  const input = prepareSchema.parse(raw)
  const directory = projectFor(input)
  const existing = readLaunchRecord(directory, input.todo_id, input.execution_id)
  prepareGate(directory, input, existing)
  const { root: repository, commit } = inspectRepository(input.repository, input, input.base)
  requireRuntime(orca)
  // Selectors use the path as Orca stored it, which may go through a symbolic link.
  const registered = required(orca.repositories(), 'list Orca repositories').repos.find(item => samePath(item.path, repository))?.path
  if (!registered) {
    throw new WorkspaceError('repository_not_registered',
      'This repository is not registered in Orca. Registering adds a project to the user\'s Orca, so ask them before running the command.',
      { register_command: `orca repo add --path ${quoted(repository)} --json` })
  }
  const installed = required(orca.installedAgents(), 'list installed agents').agents.map(item => item.id)
  if (!installed.includes(input.agent)) {
    throw new WorkspaceError('agent_not_installed', `Orca does not list ${input.agent} as installed.`, { installed })
  }

  let abandoned = false
  if (input.abandon) {
    const lost = existing?.stage === 'creating' || (existing?.stage === 'created' && !existsSync(existing.worktree!))
    if (!existing || !lost || existing.marker !== input.abandon.id) {
      throw new WorkspaceError('invalid_abandon', 'Abandon must name the current launch, and its worktree must be unknown or gone.')
    }
    if (findWorktree(orca, existing, registered)) {
      throw new WorkspaceError('invalid_abandon', 'The worktree of this launch exists. Run prepare without abandon to use it.')
    }
    abandoned = true
  }

  // Reserve the launch: from here on an interrupted call is recovered, never blindly repeated.
  const reserved = withTodoLock(directory, () => {
    prepareGate(directory, input, existing)
    const current = readLaunchRecord(directory, input.todo_id, input.execution_id)
    if (!isDeepStrictEqual(current, existing)) throw new WorkspaceError('launch_changed', 'Another process changed this launch. Read workspace status and try again.')
    if (current && !abandoned && current.stage !== 'refused') {
      if (current.repository !== repository || current.base !== input.base) {
        throw new WorkspaceError('launch_conflict', 'An earlier launch of this execution used another repository or base.',
          { launch_id: current.marker, repository: current.repository, base: current.base, worktree: current.worktree })
      }
      // Neither value was sent to Orca yet, so a newer confirmed plan or another agent can reuse the worktree.
      return { fresh: false, record: writeLaunchRecord(directory, { ...current, plan_digest: input.plan_digest, agent: input.agent }) }
    }
    return { fresh: true, record: writeLaunchRecord(directory, {
      version: 1, todo_id: input.todo_id, execution_id: input.execution_id, plan_digest: input.plan_digest,
      repository, base: input.base, base_commit: commit, agent: input.agent, ...newLaunch(),
      stage: 'creating', worktree: null, start: null,
      abandoned: [...(current?.abandoned ?? []), ...(current && input.abandon
        ? [{ kind: 'worktree' as const, id: current.marker, decision: input.abandon.decision, at: now() }] : [])],
      created_at: now(), updated_at: now(),
    }) }
  })

  let record = reserved.record
  let result = 'reused'
  if (record.stage === 'creating') {
    let path: string
    if (reserved.fresh) {
      const reply = orca.createWorktree({
        repository: registered, name: record.name, base: record.base, comment: `contribbot-launch:${record.marker} ${record.todo_id}`,
      })
      if (reply.kind === 'refused' && NO_EFFECT.has(reply.code)) {
        advance(directory, record, { stage: 'refused' })
        throw new WorkspaceError('create_refused', `Orca refused to create the worktree: ${reply.code} ${reply.message}`)
      }
      // An unusable reply is looked up right away: the worktree usually exists already.
      path = reply.kind === 'ok' ? reply.value.worktree.path : recoverWorktree(orca, record, registered)
      result = reply.kind === 'ok' ? 'created' : 'recovered'
    }
    else {
      path = recoverWorktree(orca, record, registered)
      result = 'recovered'
    }
    record = advance(directory, record, { stage: 'created', worktree: verifyWorktree(record, path) })
  }
  const state = prepareGate(directory, input, record)
  const attempt = `${record.marker}-${state.attempts.length + 1}`
  const worktree = verifyWorktree(record, record.worktree!)
  return {
    schema_version: 1, result, launch_id: record.marker, stage: record.stage, worktree, agent: record.agent,
    bind_request: {
      repo: input.repo, ...(input.data_root ? { data_root: input.data_root } : {}),
      todo_id: input.todo_id, execution_id: input.execution_id, request_id: `bind-${attempt}`,
      expected_revision: state.revision, workspace: worktree, attempt_id: `attempt-${attempt}`, owner: record.owner,
    },
    permission_notice: PERMISSION_NOTICE,
    next: 'Pass bind_request unchanged to contribbot-exec bind. Then show permission_notice to the user and, once they agree, run workspace start. No agent is running yet.',
  }
}

function promptFor(input: Identity, record: LaunchRecord): string {
  // Identifiers only: a prompt is visible in process arguments, and the plan in contribbot stays the single source.
  return [
    '你是 contribbot 一次受管执行的负责人，工作区已经绑定好，就是当前目录。',
    `仓库：${repositoryDisplay(input.repo)}`,
    `Todo ID：${record.todo_id}`,
    `执行 ID：${record.execution_id}`,
    `已确认计划的摘要：${record.plan_digest}`,
    `负责人名字（actor / owner 都用它）：${record.owner}`,
    ...(input.data_root ? [`数据目录：${input.data_root}（不是默认位置，用 contribbot-exec --data-root 读取）`] : []),
    '',
    '先用 todo_context(mode=resume) 读取计划，核对摘要，再按 todo 技能的受管流程执行，只改计划范围内的文件。',
    '读不到这个 Todo、摘要不一致，或出现暂停、取消请求时，停下说明原因；不要新建 Todo、初始化项目或改文件。',
    '没有用户明确授权，不要提交、推送、创建 PR 或结束 Todo。',
  ].join('\n')
}

function startGate(directory: string, input: Identity, record: LaunchRecord): void {
  const { state, plan } = gate(directory, input)
  const refuse = (message: string) => new WorkspaceError('not_allowed', message)
  if (plan.digest !== record.plan_digest) throw refuse('The confirmed plan changed after prepare.')
  const attempt = state.attempts.find(item => item.id === state.attempt_id)
  if (!attempt || attempt.plan_id !== plan.id) throw refuse('Bind the prepared worktree with contribbot-exec bind first.')
  if (!record.worktree || !samePath(attempt.workspace.root, record.worktree)) throw refuse('The bound workspace is not the prepared worktree.')
  if (attempt.owner !== record.owner) throw refuse('The bound owner is not the owner of this launch.')
  if (!isDeepStrictEqual(attempt.workspace.machine, localMachine())) throw refuse('The workspace is bound on another machine.')
}

export function startWorkspace(raw: unknown, orca = new OrcaClient()): Record<string, unknown> {
  const input = startSchema.parse(raw)
  const directory = projectFor(input)
  const saved = readLaunchRecord(directory, input.todo_id, input.execution_id)
  if (!saved?.worktree) throw new WorkspaceError('not_prepared', 'No prepared worktree for this execution. Run workspace prepare first.')
  let record = saved
  const worktree = saved.worktree
  if (record.stage === 'started') return started(record, 'already_started')
  startGate(directory, input, record)
  if (!input.decision) {
    throw new WorkspaceError('confirmation_required', 'Show permission_notice to the user and pass their approval of this start as decision.',
      { permission_notice: PERMISSION_NOTICE, agent: record.agent, worktree })
  }
  const decision = input.decision
  const runtimeId = requireRuntime(orca)
  const listAgents = () => {
    const list = required(orca.agents(worktree), 'list agents in the worktree')
    if (list.truncated) throw new WorkspaceError('start_unknown', 'The Orca agent list is incomplete, so this start cannot be accounted for.')
    return list.agents
  }

  if (record.stage === 'starting' && record.start) {
    const operation = record.start.operation_id
    if (input.abandon) {
      if (input.abandon.id !== operation) throw new WorkspaceError('invalid_abandon', 'Abandon must name the current start whose result is unknown.')
      if (listAgents().length) throw new WorkspaceError('invalid_abandon', 'An agent is present in this worktree. Nothing was started.')
      record = advance(directory, record, { stage: 'created', start: null,
        abandoned: [...record.abandoned, { kind: 'start', id: operation, decision: input.abandon.decision, at: now() }] })
    }
    else if (runtimeId === null || record.start.runtime_id !== runtimeId) {
      // Orca restarted: whether it still remembers the operation id is unverified, so never replay it blindly.
      const agents = listAgents()
      if (agents.length === 1 && agents[0]!.agent === record.agent) {
        record = advance(directory, record, { stage: 'started' })
        return started(record, 'recovered')
      }
      throw new WorkspaceError('start_unknown',
        'Orca restarted after the last start request, and its result cannot be determined. Ask the user to look at this worktree in Orca. '
        + 'Only if they confirm that no agent was started, pass abandon with this operation_id and their decision.',
        { operation_id: operation, worktree, agents })
    }
  }
  else if (input.abandon) throw new WorkspaceError('invalid_abandon', 'There is no start with an unknown result.')

  if (record.stage === 'created') {
    if (listAgents().length) throw new WorkspaceError('agent_present', 'An agent is already running in this worktree. Nothing was started.', { worktree })
    const before = record
    record = withTodoLock(directory, () => {
      startGate(directory, input, before)
      return advance(directory, before, { stage: 'starting', start: {
        operation_id: `${Date.now()}-${randomBytes(16).toString('hex')}`, runtime_id: runtimeId,
        prompt: promptFor(input, before), decision, at: now(),
      } })
    })
  }
  const { operation_id: operationId, prompt } = record.start!
  const reply = orca.launchAgent({ worktree, agent: record.agent, prompt, operationId })
  if (reply.kind === 'ok') return started(advance(directory, record, { stage: 'started' }), 'started')
  if (reply.kind === 'refused' && NO_EFFECT.has(reply.code)) {
    advance(directory, record, { stage: 'created', start: null })
    throw new WorkspaceError('start_refused', `Orca refused to start the agent: ${reply.code} ${reply.message}`)
  }
  throw new WorkspaceError('start_unknown', `The start request has no known result (${reply.kind === 'refused' ? reply.code : reply.reason}). `
    + 'Run workspace start again: the same operation id returns the original agent instead of starting another.', { operation_id: operationId, worktree })
}

function started(record: LaunchRecord, result: string): Record<string, unknown> {
  return {
    schema_version: 1, result, launch_id: record.marker, stage: record.stage, worktree: record.worktree, agent: record.agent, owner: record.owner,
    note: 'Orca accepted the start; this does not prove that the agent processed the prompt. It may be waiting at a permission prompt that only the user can answer in Orca. '
      + 'The started agent now owns this workspace, so do not write to it from another session. An agent state of done does not complete the Todo.',
  }
}

/** Read-only: the agent state is an observation and is never written to the Todo. */
export function workspaceStatus(raw: unknown, orca = new OrcaClient()): Record<string, unknown> {
  const input = statusSchema.parse(raw)
  const record = readLaunchRecord(projectFor(input), input.todo_id, input.execution_id)
  if (!record) return { schema_version: 1, stage: 'none' }
  const reply = record.worktree && existsSync(record.worktree) ? orca.agents(record.worktree) : null
  return {
    schema_version: 1, launch_id: record.marker, stage: record.stage, worktree: record.worktree,
    worktree_exists: Boolean(record.worktree && existsSync(record.worktree)), agent: record.agent, owner: record.owner,
    operation_id: record.start?.operation_id ?? null,
    agents: reply?.kind === 'ok' ? reply.value.agents.map(item => ({ agent: item.agent ?? null, state: item.state ?? null })) : null,
    agents_note: reply === null ? 'Not queried.' : reply.kind === 'ok'
      ? 'Observed in Orca only. done means the agent stopped its turn; it does not complete the Todo.'
      : `Could not query Orca: ${reply.kind === 'refused' ? reply.code : reply.reason}`,
  }
}
