import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { z } from 'zod'
import { unresolvedOperations } from '../execution/workflow.js'
import { todayDate } from '../storage/local-date.js'
import { TODO_UPDATABLE_STATUSES } from './enums.js'
import type { TodoStatus, TodoType } from './enums.js'
import { RecordFiles } from './record-files.js'
import { currentTodoExecution, isTerminalTodo } from './records.js'
import type { TodoItem } from './records.js'
import { TodoRequestStore, todoAddFingerprint } from './requests.js'
import type { TodoRequestReceipt } from './requests.js'
import { TodoStore } from './store.js'
import { TodoConflictError, TodoNotFoundError } from './errors.js'

export { TodoConflictError, TodoNotFoundError } from './errors.js'

/**
 * Local Todo writes shared by the MCP tools and the local app API (API design §4.3, B1).
 * Nothing here reaches the network; MCP adds GitHub lookups around it and formats the results.
 * Every write runs under the Todo lock, which also serializes separate processes.
 */

// ---------------------------------------------------------------------------------------------
// Add

export interface TodoAddPlan {
  /** Title after removing a leading `#N` from the text. */
  title: string
  /** Explicit or extracted ref, normalized to `#N` for issues; null means a slug is generated. */
  ref: string | null
  /** Set when the ref names an issue; only MCP may fill its title and type from GitHub. */
  issue_number: number | null
  /** Base slug when `ref` is null. */
  slug: string | null
}

const SLUG_STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'etc'])

export function planTodoAdd(text: string, ref?: string): TodoAddPlan {
  let title = text
  let effective: string | null = ref || null
  if (!effective) {
    const match = text.match(/^#(\d+)\s*/)
    if (match) {
      title = text.slice(match[0].length).trim() || text
      effective = `#${match[1]}`
    }
  }
  if (effective && /^#?\d+$/.test(effective)) {
    const normalized = effective.startsWith('#') ? effective : `#${effective}`
    return { title, ref: normalized, issue_number: Number.parseInt(normalized.slice(1), 10), slug: null }
  }
  if (effective) return { title, ref: effective, issue_number: null, slug: null }
  const words = text.match(/[a-z][a-z0-9]*/gi) ?? []
  const slug = words.map(word => word.toLowerCase()).filter(word => word.length > 1 && !SLUG_STOP_WORDS.has(word)).slice(0, 3).join('-')
  return { title, ref: null, issue_number: null, slug: slug || `idea-${Date.now().toString(36).slice(-4)}` }
}

export type TodoAddOutcome =
  | { outcome: 'created', todo: TodoItem, request_id: string | null }
  | { outcome: 'completed_interrupted', todo: TodoItem, request_id: string }
  | { outcome: 'already_added', todo: TodoItem, archived: boolean, request_id: string }
  | { outcome: 'request_deleted', todo_id: string, request_id: string }
  | { outcome: 'exists', todo: TodoItem }

export interface TodoAddRequest {
  text: string
  ref?: string
  request_id?: string
}

/** The steps of `todo_add` that touch only local files. MCP inserts its GitHub lookup between them. */
export class TodoAdder {
  private readonly store: TodoStore
  private readonly records: RecordFiles
  private readonly requests: TodoRequestStore
  private readonly input: { text: string, ref: string | null }
  private readonly requestId: string | null

  constructor(directory: string, request: TodoAddRequest) {
    this.store = new TodoStore(directory)
    this.records = new RecordFiles(directory)
    this.requests = new TodoRequestStore(directory)
    this.input = { text: request.text, ref: request.ref ?? null }
    this.requestId = request.request_id ?? null
  }

  /** Answers a request id that was already received; undefined when it is new. */
  replay(): TodoAddOutcome | undefined {
    if (this.requestId === null) return undefined
    return this.store.transaction(() => this.replayUnlocked(this.requests.check(this.requestId!, this.input)))
  }

  /** The Todo that already holds this ref, if any. */
  existing(ref: string): TodoAddOutcome | undefined {
    return this.store.transaction(() => this.existingUnlocked(this.store.findByRef(ref)))
  }

  commit(plan: TodoAddPlan, title: string, type: TodoType): TodoAddOutcome {
    return this.store.transaction(() => {
      if (this.requestId !== null) {
        // Another call with the same request may have finished while this one read GitHub.
        const answered = this.replayUnlocked(this.requests.check(this.requestId, this.input))
        if (answered) return answered
      }
      let ref = plan.ref
      if (ref === null) {
        const slug = plan.slug ?? `idea-${Date.now().toString(36).slice(-4)}`
        ref = slug
        let counter = 2
        while (this.store.findByRef(ref)) ref = `${slug}-${counter++}`
      }
      else {
        const duplicate = this.existingUnlocked(this.store.findByRef(ref))
        if (duplicate) return duplicate
      }
      const id = `t-${randomUUID()}`
      if (this.requestId !== null) {
        this.requests.reserve({ request_id: this.requestId, fingerprint: todoAddFingerprint(this.input), todo_id: id, ref, title, type })
      }
      const todo = this.store.add({ ref, title, type, id })
      this.records.createTodoRecord(ref, title, type, todayDate(), todo.id)
      if (this.requestId !== null) this.requests.markCreated(this.requestId)
      return { outcome: 'created', todo, request_id: this.requestId }
    })
  }

  private replayUnlocked(receipt: TodoRequestReceipt | undefined): TodoAddOutcome | undefined {
    if (!receipt || this.requestId === null) return undefined
    const found = this.store.findAnyById(receipt.todo_id)
    if (receipt.state === 'reserved') {
      const todo = found?.item ?? this.store.add({ ref: receipt.ref, title: receipt.title, type: receipt.type, id: receipt.todo_id })
      if (!found?.archived && todo.ref) this.records.createTodoRecord(todo.ref, todo.title, todo.type, todayDate(), todo.id)
      this.requests.markCreated(receipt.request_id)
      return { outcome: 'completed_interrupted', todo, request_id: receipt.request_id }
    }
    if (receipt.state === 'created' && found) {
      if (!found.archived && found.item.ref) {
        this.records.createTodoRecord(found.item.ref, found.item.title, found.item.type, todayDate(), found.item.id)
      }
      return { outcome: 'already_added', todo: found.item, archived: found.archived, request_id: receipt.request_id }
    }
    return { outcome: 'request_deleted', todo_id: receipt.todo_id, request_id: receipt.request_id }
  }

  private existingUnlocked(existing: TodoItem | undefined): TodoAddOutcome | undefined {
    if (!existing) return undefined
    let todo = existing
    if (!todo.id && todo.ref) {
      const resolved = this.store.resolveItem(todo.ref)
      if (resolved) todo = this.store.ensureTodoId(resolved.storeIndex) ?? todo
    }
    if (todo.ref) {
      this.records.ensureTodoRecord(todo.ref, todo.title, todo.type, todayDate(), todo.id,
        { adoptUnowned: !this.store.hasArchivedRef(todo.ref, todo.id) })
    }
    return { outcome: 'exists', todo }
  }
}

export const todoAddRequestSchema = z.object({
  text: z.string().trim().min(1).max(500),
  ref: z.string().trim().min(1).max(100).optional(),
  request_id: z.string().min(1).max(200).optional(),
}).strict()

/** Adds a Todo without an issue ref (app API). Issue-backed Todos need GitHub, so only MCP adds them. */
export function addLocalTodo(directory: string, input: unknown): TodoAddOutcome {
  const request = todoAddRequestSchema.parse(input)
  const plan = planTodoAdd(request.text, request.ref)
  if (plan.issue_number !== null) {
    throw new Error('Issue-backed Todos read the issue from GitHub; add them through the agent (todo_add). Nothing was created.')
  }
  const adder = new TodoAdder(directory, request)
  return adder.replay() ?? (plan.ref === null ? undefined : adder.existing(plan.ref)) ?? adder.commit(plan, plan.title, 'chore')
}

// ---------------------------------------------------------------------------------------------
// Notes and status

function noteMarker(ref: string, note: string): string {
  const digest = createHash('sha256').update(`${ref}\0${note}`).digest('hex').slice(0, 16)
  return `<!-- contribbot:todo-note ${digest} -->`
}

/** Appends a note to the Todo's record once; call under the Todo lock. */
export function appendTodoNoteUnlocked(directory: string, store: TodoStore, todo: TodoItem, note: string): 'appended' | 'already_recorded' {
  if (!todo.ref) throw new Error(`Todo "${todo.title}" has no ref-backed record. Use todo_progress evidence or assign a ref before adding a note.`)
  const path = new RecordFiles(directory).ensureTodoRecord(todo.ref, todo.title, todo.type, todayDate(), todo.id,
    { adoptUnowned: Boolean(todo.id) && !store.hasArchivedRef(todo.ref, todo.id) })
  const marker = noteMarker(todo.ref, note)
  if (readFileSync(path, 'utf-8').includes(marker)) return 'already_recorded'
  appendFileSync(path, `\n\n> Note (${todayDate()}): ${note}\n${marker}\n`, 'utf-8')
  return 'appended'
}

function activeTodo(store: TodoStore, todoId: string): { storeIndex: number, item: TodoItem } {
  const resolved = store.resolveItemById(todoId)
  if (resolved && resolved.item.id === todoId) return resolved
  if (store.listArchived().some(todo => todo.id === todoId)) throw new TodoConflictError('The Todo is archived; restore it before changing it.')
  throw new TodoNotFoundError(`No Todo with id ${todoId}.`)
}

function assertRevision(todo: TodoItem, expected: number): void {
  if ((todo.lifecycle_revision ?? 0) !== expected) {
    throw new TodoConflictError(`Todo lifecycle revision is ${todo.lifecycle_revision ?? 0}, not ${expected}; re-read the Todo and decide again.`)
  }
}

const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

export const todoStatusRequestSchema = z.object({
  status: z.enum(TODO_UPDATABLE_STATUSES),
  expected_lifecycle_revision: revision,
  /**
   * The status the caller saw. The lifecycle revision moves only on reopen and restore, so this is
   * what makes two status changes from different clients conflict instead of the last one winning.
   */
  expected_status: z.string().min(1),
}).strict()

export function setTodoStatus(directory: string, todoId: string, input: unknown): { todo: TodoItem, changed: boolean } {
  const request = todoStatusRequestSchema.parse(input)
  const store = new TodoStore(directory)
  return store.transaction(() => {
    const { storeIndex, item } = activeTodo(store, todoId)
    assertRevision(item, request.expected_lifecycle_revision)
    if (item.status !== request.expected_status) {
      throw new TodoConflictError(`Todo status is ${item.status}, not ${request.expected_status}; re-read the Todo and decide again.`)
    }
    if (item.status === request.status) return { todo: item, changed: false }
    const todo = store.update(storeIndex, { status: request.status as TodoStatus })
    if (!todo) throw new Error(`Failed to update Todo ${todoId}.`)
    return { todo, changed: true }
  })
}

export const todoNoteRequestSchema = z.object({
  note: z.string().trim().min(1).max(10_000),
  expected_lifecycle_revision: revision,
}).strict()

export function addTodoNote(directory: string, todoId: string, input: unknown): { todo: TodoItem, result: 'appended' | 'already_recorded' } {
  const request = todoNoteRequestSchema.parse(input)
  const store = new TodoStore(directory)
  return store.transaction(() => {
    const { item } = activeTodo(store, todoId)
    assertRevision(item, request.expected_lifecycle_revision)
    return { todo: item, result: appendTodoNoteUnlocked(directory, store, item, request.note) }
  })
}

// ---------------------------------------------------------------------------------------------
// Cancel

export const todoCancelRequestSchema = z.object({
  expected_lifecycle_revision: revision,
  decision: z.string().trim().min(1).max(2_000),
}).strict()

export function cancelTodo(directory: string, todoId: string, input: unknown): TodoItem {
  const request = todoCancelRequestSchema.parse(input)
  const store = new TodoStore(directory)
  return store.transaction(() => {
    activeTodo(store, todoId)
    return store.cancelTodo(todoId, request.expected_lifecycle_revision, request.decision)
  })
}

// ---------------------------------------------------------------------------------------------
// Archive: preview, then confirm exact ids with the previewed snapshots

export const archiveSelectionSchema = z.object({
  todo_id: z.string().min(1),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type ArchiveSelection = z.infer<typeof archiveSelectionSchema>
export const archiveSelectionsSchema = z.array(archiveSelectionSchema).max(1000)

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function todoArchiveSnapshot(todo: TodoItem): string {
  const { archived: _archived, pending_transition: _pending, ...content } = todo as TodoItem & { archived?: string }
  return createHash('sha256').update(canonical(content)).digest('hex')
}

function assertSettledTerminal(todo: TodoItem): void {
  if (!isTerminalTodo(todo) || currentTodoExecution(todo)) throw new Error('Only an ended Todo with no open execution can be archived.')
  for (const execution of todo.executions) {
    const state = execution.workflow
    if (state && (!state.closure || state.closing_id || unresolvedOperations(state).length)) {
      throw new Error('Managed execution has unresolved work or closure; reconcile it before archival.')
    }
  }
}

export interface ArchivePreviewRow {
  todo_id: string | null
  title: string
  status: TodoStatus
  /** Present only when the Todo can be selected. */
  snapshot: string | null
  note: string
}

/** Lists ended Todos and the snapshot each selection must carry. `prepare` assigns ids to legacy Todos. */
export function previewArchive(directory: string, options: { prepare?: boolean } = {}): { rows: ArchivePreviewRow[], eligible: ArchiveSelection[] } {
  const store = new TodoStore(directory)
  return store.transaction(() => {
    const archived = store.listArchived()
    if (options.prepare) {
      for (const [index, todo] of store.list().entries()) {
        if (!isTerminalTodo(todo) || todo.id || todo.pending_transition) continue
        assertSettledTerminal(todo)
        store.ensureTodoId(index)
      }
    }
    const rows: ArchivePreviewRow[] = []
    const eligible: ArchiveSelection[] = []
    for (const todo of store.list().filter(isTerminalTodo)) {
      let note = 'Not archived; requires explicit selection.'
      let snapshot: string | null = null
      try {
        assertSettledTerminal(todo)
        if (todo.pending_transition || archived.some(item => item.id === todo.id && todo.id)) {
          note = 'Pending transition; reconcile the original request, do not start new archival.'
        }
        else if (!todo.id) note = 'Legacy identity missing. Use prepare=true, then review the new preview.'
        else {
          snapshot = todoArchiveSnapshot(todo)
          eligible.push({ todo_id: todo.id, snapshot })
        }
      }
      catch (error) { note = (error as Error).message }
      rows.push({ todo_id: todo.id ?? null, title: todo.title, status: todo.status, snapshot, note })
    }
    return { rows, eligible }
  })
}

export interface ArchiveResultRow {
  todo_id: string
  result: 'success' | 'failed'
  note: string
  /** True when the Todo changed after the preview: preview again and ask again. */
  conflict: boolean
}

/** Archives exactly the selected Todos whose content still matches the previewed snapshot. */
export function archiveSelected(directory: string, input: unknown): ArchiveResultRow[] {
  const selected = archiveSelectionsSchema.parse(input)
  if (new Set(selected.map(item => item.todo_id)).size !== selected.length) throw new Error('Duplicate Todo selections.')
  const store = new TodoStore(directory)
  return selected.map((selection) => {
    try {
      const note = store.transaction(() => {
        const active = store.list().find(todo => todo.id === selection.todo_id)
        const archived = store.listArchived().find(todo => todo.id === selection.todo_id)
        const todo = active ?? archived
        if (!todo) throw new TodoNotFoundError('Selected Todo no longer exists.')
        if (todo.pending_transition === 'restore') throw new Error('Restoration is pending; reconcile it first.')
        assertSettledTerminal(todo)
        if (todoArchiveSnapshot(todo) !== selection.snapshot) throw new TodoConflictError('Todo changed after preview; review and confirm a new snapshot.')
        if (!active) return 'Already archived; no changes.'
        if (archived && todoArchiveSnapshot(archived) !== selection.snapshot) throw new TodoConflictError('Archive conflicts with the selected snapshot.')
        store.archiveAndDelete(store.list().findIndex(item => item.id === selection.todo_id))
        return archived ? 'Reconciled partial archival.' : 'Archived; outcome and history preserved.'
      })
      return { todo_id: selection.todo_id, result: 'success' as const, note, conflict: false }
    }
    catch (error) {
      return { todo_id: selection.todo_id, result: 'failed' as const, note: (error as Error).message, conflict: error instanceof TodoConflictError }
    }
  })
}

// ---------------------------------------------------------------------------------------------
// Delete, complete (unmanaged), restore — MCP-only today (package boundary K3): the tool resolves
// the project and formats; the rules live here with the other local Todo writes.

/** Deletes a Todo (by index, ref, title or id) and its owned implementation record. */
export function deleteLocalTodo(directory: string, indexOrText: string, options: { force?: boolean } = {}): TodoItem {
  const store = new TodoStore(directory)
  const records = new RecordFiles(directory)
  return store.transaction(() => {
    let resolved = store.resolveItem(indexOrText)
    if (!resolved) throw new TodoNotFoundError(`Todo not found: "${indexOrText}". Use todo_list to see available items.`)
    if (!resolved.item.id && resolved.item.ref && store.hasArchivedRef(resolved.item.ref)) {
      const identified = store.ensureTodoId(resolved.storeIndex)
      if (!identified) throw new Error(`Failed to assign a stable id to todo "${indexOrText}" before deletion.`)
      resolved = { ...resolved, item: identified }
    }
    const deleted = store.delete(resolved.storeIndex, { force: options.force === true })
    if (!deleted) throw new Error(`Failed to delete todo at index ${resolved.storeIndex}.`)
    if (deleted.ref) {
      const recordPath = records.resolveOwnedRefPath(deleted.ref, deleted.id)
      if (recordPath && existsSync(recordPath)) unlinkSync(recordPath)
    }
    return deleted
  })
}

/** Marks an unmanaged Todo done without archiving it; managed completion goes through closure. */
export function completeLocalTodo(directory: string, indexOrText: string): TodoItem {
  const store = new TodoStore(directory)
  const records = new RecordFiles(directory)
  return store.transaction(() => {
    const resolved = store.resolveItemForArchival(indexOrText)
    if (!resolved) throw new TodoNotFoundError(`Todo not found: "${indexOrText}". Use todo_list to see available items.`)
    const identified = resolved.item.id ? resolved.item : store.ensureTodoId(resolved.storeIndex)
    if (!identified?.id) throw new Error(`Failed to assign a stable id to todo "${indexOrText}" before archival.`)
    if (identified.ref) {
      records.ensureTodoRecord(identified.ref, identified.title, identified.type, todayDate(), identified.id,
        { adoptUnowned: !store.hasArchivedRef(identified.ref, identified.id) })
    }
    const completed = store.completeTodo(resolved.storeIndex, 'done', 'Todo completed.')
    if (!completed) throw new Error(`Failed to complete todo at index ${resolved.storeIndex}.`)
    return completed
  })
}

/** Makes an archived Todo visible again by its exact id. Does not reopen or start it. */
export function restoreTodo(directory: string, todoId: string): TodoItem {
  const store = new TodoStore(directory)
  return store.transaction(() => {
    if (store.resolveItemFromAll(todoId)?.id !== todoId) throw new Error('Exact stable Todo id required to restore.')
    const restored = store.restoreArchived(todoId)
    const current = restored ?? store.resolveItemById(todoId)
    if (!current || current.item.id !== todoId) throw new Error('Exact stable Todo id required to restore.')
    return current.item
  })
}
