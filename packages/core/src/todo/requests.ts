import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { z } from 'zod'
import { safeWriteFileSync } from '../storage/files.js'
import { assertNoSymlinks } from '../storage/paths.js'
import { TODO_TYPES } from './enums.js'
import { withTodoLock } from './lock.js'

// Todo workflow next steps, batch 2 (docs/plans/2026-09-24-todo-workflow-next-steps.md §5):
// one creation request, retried after a lost reply, converges on one Todo.
//
// `todo-requests.yaml` is a journal next to `todos.yaml`. A request is reserved before the
// Todo is written and marked created afterwards, all under the project lock, so a crash between
// the files is recovered by the next retry with the same Todo ID. Receipts are never removed:
// a retry that arrives after the Todo was deleted must not bring it back.

export const TODO_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export const TODO_REQUEST_STATES = ['reserved', 'created', 'deleted'] as const
export type TodoRequestState = typeof TODO_REQUEST_STATES[number]

const receiptSchema = z.object({
  request_id: z.string().regex(TODO_REQUEST_ID),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  todo_id: z.string().min(1),
  ref: z.string().nullable(),
  title: z.string(),
  type: z.enum(TODO_TYPES),
  state: z.enum(TODO_REQUEST_STATES),
  at: z.string(),
  updated_at: z.string(),
}).strict()

const fileSchema = z.object({
  schema_version: z.literal(1),
  requests: z.array(receiptSchema),
}).strict()

export type TodoRequestReceipt = z.infer<typeof receiptSchema>

/** What one creation request asked for. Only creation semantics: no time, transport or envelope. */
export interface TodoAddRequestInput {
  text: string
  ref: string | null
}

export function todoAddFingerprint(input: TodoAddRequestInput): string {
  return createHash('sha256').update(JSON.stringify(['todo-add-v1', input.text, input.ref]), 'utf8').digest('hex')
}

export function assertTodoRequestId(value: string): string {
  if (!TODO_REQUEST_ID.test(value)) {
    throw new Error('request_id must be 1-128 characters of letters, digits, ".", "_", ":" or "-", starting with a letter or digit.')
  }
  return value
}

export class TodoRequestConflictError extends Error {
  readonly receipt: TodoRequestReceipt

  constructor(receipt: TodoRequestReceipt) {
    super(`request_id ${receipt.request_id} was already used for different Todo input (Todo ID ${receipt.todo_id}). Nothing was written. Use a new request_id for a different Todo.`)
    this.receipt = receipt
  }
}

export class TodoRequestStore {
  private readonly baseDir: string
  private readonly path: string

  constructor(baseDir: string) {
    this.baseDir = baseDir
    this.path = join(baseDir, 'todo-requests.yaml')
  }

  list(): TodoRequestReceipt[] {
    assertNoSymlinks(this.path)
    if (!existsSync(this.path)) return []
    const document = parseDocument(readFileSync(this.path, 'utf8'), { uniqueKeys: true })
    const problem = document.errors[0] ?? document.warnings[0]
    if (problem) throw new Error(`Invalid Todo request journal ${this.path}: ${problem.message}`)
    const parsed = fileSchema.safeParse(document.toJS({ maxAliasCount: 0 }))
    if (!parsed.success) throw new Error(`Invalid Todo request journal ${this.path}: ${parsed.error.message}`)
    const seen = new Set<string>()
    for (const receipt of parsed.data.requests) {
      if (seen.has(receipt.request_id)) throw new Error(`Duplicate request_id ${receipt.request_id} in ${this.path}.`)
      seen.add(receipt.request_id)
    }
    return parsed.data.requests
  }

  get(requestId: string): TodoRequestReceipt | undefined {
    return this.list().find(receipt => receipt.request_id === requestId)
  }

  /**
   * The receipt for this request, checked against the input. Throws on a fingerprint conflict;
   * undefined when the request is new.
   */
  check(requestId: string, input: TodoAddRequestInput): TodoRequestReceipt | undefined {
    const receipt = this.get(assertTodoRequestId(requestId))
    if (receipt && receipt.fingerprint !== todoAddFingerprint(input)) throw new TodoRequestConflictError(receipt)
    return receipt
  }

  reserve(input: Omit<TodoRequestReceipt, 'state' | 'at' | 'updated_at'>): TodoRequestReceipt {
    return withTodoLock(this.baseDir, () => {
      const requests = this.list()
      if (requests.some(receipt => receipt.request_id === input.request_id)) {
        throw new Error(`request_id ${input.request_id} is already reserved.`)
      }
      const now = new Date().toISOString()
      const receipt = receiptSchema.parse({ ...input, state: 'reserved', at: now, updated_at: now })
      this.save([...requests, receipt])
      return receipt
    })
  }

  markCreated(requestId: string): void {
    this.transition(receipt => receipt.request_id === requestId && receipt.state === 'reserved', 'created')
  }

  /** Called when a Todo is deleted: retries of the request that created it stay answered. */
  markTodoDeleted(todoId: string): void {
    this.transition(receipt => receipt.todo_id === todoId && receipt.state !== 'deleted', 'deleted')
  }

  private transition(match: (receipt: TodoRequestReceipt) => boolean, state: TodoRequestState): void {
    withTodoLock(this.baseDir, () => {
      if (!existsSync(this.path)) return
      const requests = this.list()
      if (!requests.some(match)) return
      const now = new Date().toISOString()
      this.save(requests.map(receipt => match(receipt) ? { ...receipt, state, updated_at: now } : receipt))
    })
  }

  private save(requests: TodoRequestReceipt[]): void {
    if (!existsSync(this.baseDir)) mkdirSync(this.baseDir, { recursive: true })
    assertNoSymlinks(this.path)
    safeWriteFileSync(this.path, stringify({ schema_version: 1, requests }))
  }
}
