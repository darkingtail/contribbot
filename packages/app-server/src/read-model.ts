import { basename, join } from 'node:path'
import { inferMode, type ProjectMode, type RepoConfigData } from 'contribbot-core/repository/config'
import { scanStoredProjects, type StoredProject } from 'contribbot-core/repository/projects'
import { repositoryDigest, repositoryDisplay, type RepositoryRef } from 'contribbot-core/repository/ref'
import { PatrolStore } from 'contribbot-core/patrol/store'
import { assertNoSymlinks } from 'contribbot-core/storage/paths'
import { readArchivedTodoItems, readTodoItems } from 'contribbot-core/todo/file-read'
import { TODO_STATUSES, type TodoStatus } from 'contribbot-core/todo/enums'
import { currentTodoExecution, type TodoItem } from 'contribbot-core/todo/records'
import { readTodoRecord } from 'contribbot-core/todo/refs'
import { unsettledRemoteEffects } from 'contribbot-core/todo/remote-effects'
import { suggestNext, type NextSuggestion } from 'contribbot-core/execution/next'
import { UpstreamStore, type DailyCommit, type UpstreamVersion } from 'contribbot-core/upstream/store'
import { KnowledgeProposalStore, type KnowledgeProposal } from 'contribbot-core/knowledge/proposals'
import { listKnowledgeEntries, readKnowledgeEntry, type KnowledgeEntry } from 'contribbot-core/knowledge/entries'
import { projectAttention, type AttentionItem, type WaitingItem } from 'contribbot-core/attention'

// Read model for the A1 endpoints. It only arranges what core already reads; it holds no
// business rules and never writes (B1 writes are in writes.ts, through core's Todo service). Unreadable data is reported in `problems`, never shown as 0.

export const PROJECT_STATUSES = ['active', 'archived', 'all'] as const
export type ProjectStatusFilter = typeof PROJECT_STATUSES[number]

export interface Problem {
  code: string
  digest: string | null
  message: string
}

export interface Result<T> {
  data: T
  problems: Problem[]
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export interface TodoCounts {
  total: number
  by_status: Record<TodoStatus, number>
}

export interface PatrolSummary {
  run_id: string | null
  status: string
  recorded_at: string | null
}

export interface ProjectSummary {
  digest: string
  repository: RepositoryRef
  display: string
  mode: ProjectMode
  lifecycle: RepoConfigData['lifecycle']
  parent: RepoConfigData['parent']
  tracking: RepoConfigData['tracking']
  todos: TodoCounts | null
  patrol: PatrolSummary | null
}

export interface ExecutionSummary {
  id: string
  goal: string
  phase: string
  next: string
  blocked_on: string | null
  opened_at: string
  closed_at: string | null
  outcome: string | null
  managed: boolean
}

export interface TodoSummary {
  id: string | null
  ref: string | null
  title: string
  type: string
  status: TodoStatus
  difficulty: string | null
  lifecycle_revision: number
  branch: string | null
  pr: number | null
  pull_requests: { repository: RepositoryRef, number: number }[]
  created: string
  updated: string
  execution: ExecutionSummary | null
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

function problem(code: string, directory: string, error: unknown): Problem {
  const name = basename(directory)
  return { code, digest: /^[a-f0-9]{64}$/.test(name) ? name : null, message: message(error) }
}

function readTodos(directory: string, problems: Problem[]): TodoItem[] | null {
  try {
    assertNoSymlinks(join(directory, 'todos.yaml'))
    return readTodoItems(directory)
  }
  catch (error) {
    problems.push(problem('todo_data_unreadable', directory, error))
    return null
  }
}

function countTodos(items: TodoItem[]): TodoCounts {
  const byStatus = Object.fromEntries(TODO_STATUSES.map(status => [status, 0])) as Record<TodoStatus, number>
  for (const item of items) byStatus[item.status] += 1
  return { total: items.length, by_status: byStatus }
}

function readPatrol(directory: string, problems: Problem[]): PatrolSummary | null {
  try {
    const latest = new PatrolStore(directory).readLatest()
    return { run_id: latest.runId, status: latest.status, recorded_at: latest.recordedAt }
  }
  catch (error) {
    problems.push(problem('patrol_data_unreadable', directory, error))
    return null
  }
}

function summarize({ directory, config }: StoredProject, problems: Problem[]): ProjectSummary {
  const items = readTodos(directory, problems)
  return {
    digest: repositoryDigest(config.repository),
    repository: config.repository,
    display: repositoryDisplay(config.repository),
    mode: inferMode(config),
    lifecycle: config.lifecycle,
    parent: config.parent,
    tracking: config.tracking,
    todos: items === null ? null : countTodos(items),
    patrol: readPatrol(directory, problems),
  }
}

function scan(root: string | undefined): { projects: StoredProject[], problems: Problem[] } {
  const result = scanStoredProjects(root)
  return {
    projects: result.projects,
    problems: result.problems.map(entry => problem(entry.code, entry.directory, entry.message)),
  }
}

export function parseProjectStatus(value: string | null): ProjectStatusFilter {
  const status = value ?? 'active'
  if (!(PROJECT_STATUSES as readonly string[]).includes(status)) {
    throw new ApiError(400, 'invalid_status', `Project status must be one of: ${PROJECT_STATUSES.join(', ')}.`)
  }
  return status as ProjectStatusFilter
}

export function parseTodoStatus(value: string | null): TodoStatus | null {
  if (value === null) return null
  if (!(TODO_STATUSES as readonly string[]).includes(value)) {
    throw new ApiError(400, 'invalid_status', `Todo status must be one of: ${TODO_STATUSES.join(', ')}.`)
  }
  return value as TodoStatus
}

export function listProjects(root: string | undefined, status: ProjectStatusFilter): Result<ProjectSummary[]> {
  const { projects, problems } = scan(root)
  const data = projects
    .filter(project => status === 'all' || project.config.lifecycle.status === status)
    .map(project => summarize(project, problems))
    .sort((a, b) => a.display.localeCompare(b.display) || a.digest.localeCompare(b.digest))
  return { data, problems }
}

export function findProject(root: string | undefined, digest: string): { project: StoredProject, problems: Problem[] } {
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    throw new ApiError(400, 'invalid_digest', 'A project is addressed by its 64-character repository digest.')
  }
  const { projects, problems } = scan(root)
  const project = projects.find(entry => basename(entry.directory) === digest)
  if (project) return { project, problems: problems.filter(entry => entry.digest === digest) }
  const broken = problems.find(entry => entry.digest === digest)
  if (broken) throw new ApiError(422, 'project_unreadable', broken.message)
  throw new ApiError(404, 'project_not_found', `No project with digest ${digest}.`)
}

export function getProject(root: string | undefined, digest: string): Result<ProjectSummary & { config: RepoConfigData }> {
  const { project, problems } = findProject(root, digest)
  return { data: { ...summarize(project, problems), config: project.config }, problems }
}

export function summarizeTodo(item: TodoItem): TodoSummary {
  const execution = currentTodoExecution(item)
  return {
    id: item.id ?? null,
    ref: item.ref,
    title: item.title,
    type: item.type,
    status: item.status,
    difficulty: item.difficulty,
    lifecycle_revision: item.lifecycle_revision ?? 0,
    branch: item.branch,
    pr: item.pr,
    pull_requests: (item.pull_requests ?? []).map(pull => ({ repository: pull.repo, number: pull.number })),
    created: item.created,
    updated: item.updated,
    execution: execution ? {
      id: execution.id,
      goal: execution.goal,
      phase: execution.phase,
      next: execution.next,
      blocked_on: execution.blocked_on,
      opened_at: execution.opened_at,
      closed_at: execution.closed_at,
      outcome: execution.outcome,
      managed: execution.workflow !== undefined,
    } : null,
  }
}

export function listTodos(root: string | undefined, digest: string, status: TodoStatus | null): Result<TodoSummary[] | null> {
  const { project, problems } = findProject(root, digest)
  const items = readTodos(project.directory, problems)
  if (items === null) return { data: null, problems }
  return { data: items.filter(item => status === null || item.status === status).map(summarizeTodo), problems }
}

/**
 * The stored Todo as core reads it, current list first, then the archive, with its
 * implementation record (`todos/<ref>.md`, which also holds the last cached PR review notes).
 * PR reviews are not refreshed here: that needs GitHub and stays with MCP.
 */
/**
 * The same sourced suggestion MCP's `todo_context` gives (core `suggestNext`), with unsettled
 * remote effects as pending input. If the journal cannot be read the suggestion is withheld
 * (null plus a problem), because a missing pending effect would make it wrong, not just vague.
 */
function nextFor(directory: string, todo: TodoItem, problems: Problem[]): NextSuggestion | null {
  let pending: { kind: 'remote_effect', id: string, at: string, summary: string }[] = []
  if (todo.id) {
    try {
      pending = unsettledRemoteEffects(directory, todo.id).map(effect => ({
        kind: 'remote_effect', id: effect.id, at: effect.started_at,
        summary: `${effect.request.kind} request ${effect.id} is ${effect.state}.`,
      }))
    }
    catch (error) {
      problems.push(problem('remote_effects_unreadable', directory, error))
      return null
    }
  }
  return suggestNext(todo, { pending })
}

export function getTodo(root: string | undefined, digest: string, todoId: string): Result<{ todo: TodoItem, archived: boolean, summary: TodoSummary, record: string | null, next_suggestion: NextSuggestion | null }> {
  if (!todoId || todoId.length > 200 || /[\u0000-\u001f]/.test(todoId)) {
    throw new ApiError(400, 'invalid_todo_id', 'Todo id is empty, too long or contains control characters.')
  }
  const { project, problems } = findProject(root, digest)
  const read = (archived: boolean) => {
    try { return archived ? readArchivedTodoItems(project.directory) : readTodoItems(project.directory) }
    catch (error) {
      throw new ApiError(422, archived ? 'todo_archive_unreadable' : 'todo_data_unreadable', message(error))
    }
  }
  for (const archived of [false, true]) {
    const todo = read(archived).find(item => item.id === todoId)
    if (todo) {
      let record: string | null = null
      if (todo.ref !== null) {
        try { record = readTodoRecord(project.directory, todo.ref) }
        catch (error) { problems.push(problem('todo_record_unreadable', project.directory, error)) }
      }
      return { data: { todo, archived, summary: summarizeTodo(todo), record, next_suggestion: nextFor(project.directory, todo, problems) }, problems }
    }
  }
  throw new ApiError(404, 'todo_not_found', `No Todo with id ${todoId} in project ${digest}.`)
}

export interface UpstreamSource {
  /** Repository digest of the upstream source; B2 writes address a source by it. */
  digest: string
  repository: RepositoryRef
  display: string
  versions: UpstreamVersion[]
  daily: { last_checked: string | null, total: number, pending: DailyCommit[] }
}

/** Tracked sources, version sync status and daily commits that still need a decision. */
export function getUpstream(root: string | undefined, digest: string): Result<{ tracking: RepoConfigData['tracking'], sources: UpstreamSource[] | null }> {
  const { project, problems } = findProject(root, digest)
  let sources: UpstreamSource[] | null = null
  try {
    sources = new UpstreamStore(project.directory).snapshot().map(source => ({
      digest: repositoryDigest(source.repository),
      repository: source.repository,
      display: repositoryDisplay(source.repository),
      versions: source.versions,
      daily: {
        last_checked: source.daily.last_checked,
        total: source.daily.commits.length,
        pending: source.daily.commits.filter(commit => commit.action === null),
      },
    }))
  }
  catch (error) { problems.push(problem('upstream_data_unreadable', project.directory, error)) }
  return { data: { tracking: project.config.tracking, sources }, problems }
}

export function getPatrolLatest(root: string | undefined, digest: string): Result<(PatrolSummary & { report: string }) | null> {
  const { project, problems } = findProject(root, digest)
  try {
    const latest = new PatrolStore(project.directory).readLatest()
    return { data: { run_id: latest.runId, status: latest.status, recorded_at: latest.recordedAt, report: latest.report }, problems }
  }
  catch (error) {
    problems.push(problem('patrol_data_unreadable', project.directory, error))
    return { data: null, problems }
  }
}

export interface KnowledgeView {
  entries: KnowledgeEntry[] | null
  proposals: {
    counts: Record<KnowledgeProposal['status'], number>
    pending: Array<Pick<KnowledgeProposal, 'id' | 'target' | 'action' | 'title' | 'rationale' | 'created_at' | 'source_type' | 'proposed_content'> & { evidence_count: number }>
  } | null
}

/** Knowledge is frozen: entries and pending proposals are shown; reviewing a proposal is the one write (B2, writes.ts). */
export function getKnowledge(root: string | undefined, digest: string): Result<KnowledgeView> {
  const { project, problems } = findProject(root, digest)
  const data: KnowledgeView = { entries: null, proposals: null }
  try { data.entries = listKnowledgeEntries(project.directory) }
  catch (error) { problems.push(problem('knowledge_data_unreadable', project.directory, error)) }
  try {
    const all = new KnowledgeProposalStore(project.directory).list()
    const counts = { pending: 0, applied: 0, rejected: 0, rolled_back: 0 } as Record<KnowledgeProposal['status'], number>
    for (const proposal of all) counts[proposal.status] = (counts[proposal.status] ?? 0) + 1
    data.proposals = {
      counts,
      pending: all.filter(proposal => proposal.status === 'pending').map(proposal => ({
        id: proposal.id, target: proposal.target, action: proposal.action, title: proposal.title,
        rationale: proposal.rationale, created_at: proposal.created_at, source_type: proposal.source_type,
        proposed_content: proposal.proposed_content, evidence_count: proposal.evidence_count ?? 1,
      })),
    }
  }
  catch (error) { problems.push(problem('knowledge_proposals_unreadable', project.directory, error)) }
  return { data, problems }
}

export function getKnowledgeEntry(root: string | undefined, digest: string, name: string): Result<{ name: string, content: string }> {
  const { project, problems } = findProject(root, digest)
  let content: string | null
  try { content = readKnowledgeEntry(project.directory, name) }
  catch (error) { throw new ApiError(400, 'invalid_knowledge_name', message(error)) }
  if (content === null) throw new ApiError(404, 'knowledge_not_found', `No knowledge entry ${name} in project ${digest}.`)
  return { data: { name, content }, problems }
}

/**
 * Across active projects: what needs the user and what is waiting on someone else
 * (design §4.4). Unreadable data shows up both in `problems` and as a `data_problem` item.
 */
export function getAttention(root: string | undefined): Result<{ needs_you: AttentionItem[], waiting: WaitingItem[] }> {
  const { projects, problems } = scan(root)
  const needsYou: AttentionItem[] = []
  const waiting: WaitingItem[] = []
  for (const project of projects) {
    if (project.config.lifecycle.status !== 'active') continue
    const result = projectAttention(project.directory, project.config)
    needsYou.push(...result.needs_you)
    waiting.push(...result.waiting)
    for (const entry of result.problems) problems.push(problem(entry.code, project.directory, entry.message))
  }
  const names = new Map(projects.map(project => [basename(project.directory), repositoryDisplay(project.config.repository)]))
  for (const entry of problems) {
    needsYou.push({
      type: 'data_problem', digest: entry.digest ?? '', repository: (entry.digest && names.get(entry.digest)) ?? entry.digest ?? '',
      at: null, target: { kind: 'project', digest: entry.digest ?? '' }, summary: entry.message,
    })
  }
  const order = (a: { at: string | null, digest: string }, b: { at: string | null, digest: string }) =>
    (b.at ?? '').localeCompare(a.at ?? '') || a.digest.localeCompare(b.digest)
  return { data: { needs_you: needsYou.sort(order), waiting: waiting.sort(order) }, problems }
}
