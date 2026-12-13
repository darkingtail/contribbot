import { applyKnowledgeProposal, rejectKnowledgeProposal } from 'contribbot-core/knowledge/review'
import { ConflictError, NotFoundError } from 'contribbot-core/storage/errors'
import {
  addLocalTodo, addTodoNote, archiveSelected, cancelTodo, previewArchive, setTodoStatus, TodoNotFoundError,
} from 'contribbot-core/todo/service'
import { UpstreamStore } from 'contribbot-core/upstream/store'
import { ApiError, findProject, summarizeTodo, type Result } from './read-model.js'

// B1/B2 (API design §4.3): local writes only. Every rule is in core (the Todo service, the
// upstream store, knowledge review), the same code the MCP tools call; this module only routes,
// picks the HTTP status, and shapes the reply. Nothing here starts a network request.

export interface WriteResult {
  status: number
  result: Result<unknown>
}

function done(data: unknown, status = 200): WriteResult {
  return { status, result: { data, problems: [] } }
}

/** Maps service errors: stale view → 409, missing → 404, bad input → 422, rule refusal → 422. */
export function writeError(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  if (error instanceof ConflictError) return new ApiError(409, 'conflict', error.message)
  if (error instanceof TodoNotFoundError) return new ApiError(404, 'todo_not_found', error.message)
  if (error instanceof NotFoundError) return new ApiError(404, 'not_found', error.message)
  if (error instanceof Error && error.name === 'ZodError' && 'issues' in error && Array.isArray(error.issues)) {
    const issues = (error.issues as { path: (string | number)[], message: string }[])
      .map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`)
    return new ApiError(422, 'invalid_request', issues.join('; '))
  }
  if (error instanceof Error && error.message.startsWith('Timed out waiting for Todo transaction')) {
    return new ApiError(503, 'todo_busy', error.message)
  }
  return new ApiError(422, 'rejected', error instanceof Error ? error.message : String(error))
}

// Stable ids are `t-<uuid>`; the service matches them exactly. The prefix keeps `archive` apart.
const TODO_ID = /^t-[A-Za-z0-9-]{1,100}$/

/** `path` is what follows `/projects/{digest}/todos`. */
export function todoWrite(root: string | undefined, digest: string, path: string[], body: unknown): WriteResult {
  const { directory } = findProject(root, digest).project
  try {
    if (path.length === 0) {
      const added = addLocalTodo(directory, body)
      const todo = 'todo' in added ? summarizeTodo(added.todo) : null
      const created = added.outcome === 'created' || added.outcome === 'completed_interrupted'
      return done({ ...added, todo }, created ? 201 : 200)
    }
    if (path[0] === 'archive' && path.length === 2 && path[1] === 'preview') {
      const options = body === undefined || body === null ? {} : body
      if (typeof options !== 'object' || Array.isArray(options)
        || Object.keys(options).some(key => key !== 'prepare')
        || ('prepare' in options && typeof options.prepare !== 'boolean')) {
        throw new ApiError(422, 'invalid_request', 'The preview body is {} or {"prepare": true}.')
      }
      return done(previewArchive(directory, { prepare: (options as { prepare?: boolean }).prepare === true }))
    }
    if (path[0] === 'archive' && path.length === 1) {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join() !== 'selections') {
        throw new ApiError(422, 'invalid_request', 'Send {"selections": [{"todo_id", "snapshot"}, …]} exactly as the preview returned them.')
      }
      return done({ results: archiveSelected(directory, (body as { selections: unknown }).selections) })
    }
    const [todoId, action] = path
    if (path.length === 2 && todoId !== undefined && TODO_ID.test(todoId)) {
      if (action === 'status') {
        const { todo, changed } = setTodoStatus(directory, todoId, body)
        return done({ changed, todo: summarizeTodo(todo) })
      }
      if (action === 'notes') {
        const { todo, result } = addTodoNote(directory, todoId, body)
        return done({ result, todo: summarizeTodo(todo) })
      }
      if (action === 'cancel') return done({ todo: summarizeTodo(cancelTodo(directory, todoId, body)) })
    }
  }
  catch (error) { throw writeError(error) }
  throw new ApiError(404, 'not_found', 'No such Todo write. See the local app API design §4.3.')
}

const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
const DIGEST = /^[0-9a-f]{64}$/
const PROPOSAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

function objectBody(body: unknown, allowed: string[], shape: string): Record<string, unknown> {
  const value = body === undefined || body === null ? {} : body
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new ApiError(422, 'invalid_request', `The body is ${shape}.`)
  }
  return value as Record<string, unknown>
}

/** `path` is what follows `/projects/{digest}/upstream`. B2: skip only; issue / PR / todo actions stay in MCP. */
export function upstreamWrite(root: string | undefined, digest: string, path: string[], body: unknown): WriteResult {
  const { directory } = findProject(root, digest).project
  const [daily, sha, action] = path
  if (path.length !== 3 || daily !== 'daily' || action !== 'skip' || sha === undefined) {
    throw new ApiError(404, 'not_found', 'Upstream writes: POST .../upstream/daily/{sha}/skip.')
  }
  if (!SHA.test(sha)) throw new ApiError(422, 'invalid_request', 'Address the commit by its full lowercase SHA.')
  const shape = '{"source": "<upstream source digest>", "expected_action": null}'
  const request = objectBody(body, ['source', 'expected_action'], shape)
  if (typeof request.source !== 'string' || !DIGEST.test(request.source) || !('expected_action' in request)
    || (request.expected_action !== null && typeof request.expected_action !== 'string')) {
    throw new ApiError(422, 'invalid_request', `The body is ${shape}.`)
  }
  try {
    const decided = new UpstreamStore(directory).decideDailyCommit(request.source, sha, 'skip', request.expected_action as never)
    return done(decided)
  }
  catch (error) { throw writeError(error) }
}

/** `path` is what follows `/projects/{digest}/knowledge`. B2: review a pending proposal. */
export function knowledgeWrite(root: string | undefined, digest: string, path: string[], body: unknown): WriteResult {
  const { directory } = findProject(root, digest).project
  const [proposals, id, action] = path
  if (path.length !== 3 || proposals !== 'proposals' || id === undefined || (action !== 'apply' && action !== 'reject')) {
    throw new ApiError(404, 'not_found', 'Knowledge writes: POST .../knowledge/proposals/{id}/apply or /reject.')
  }
  if (!PROPOSAL_ID.test(id)) throw new ApiError(422, 'invalid_request', 'Proposal id is not valid.')
  try {
    if (action === 'apply') {
      objectBody(body, [], '{}')
      const { proposal, applied_at } = applyKnowledgeProposal(directory, id)
      return done({ proposal: { id: proposal.id, target: proposal.target, action: proposal.action, status: proposal.status }, applied_at })
    }
    const request = objectBody(body, ['reason'], '{"reason"?: string}')
    if (request.reason !== undefined && (typeof request.reason !== 'string' || request.reason.length > 2000)) {
      throw new ApiError(422, 'invalid_request', 'reason is an optional string of at most 2000 characters.')
    }
    const reason = typeof request.reason === 'string' && request.reason.trim() ? request.reason.trim() : undefined
    const proposal = rejectKnowledgeProposal(directory, id, reason)
    return done({ proposal: { id: proposal.id, target: proposal.target, action: proposal.action, status: proposal.status } })
  }
  catch (error) { throw writeError(error) }
}

