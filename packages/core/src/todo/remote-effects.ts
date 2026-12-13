import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { repositoryRefSchema } from '../repository/ref.js'
import { safeWriteFileSync } from '../storage/files.js'
import { withTodoLock } from './lock.js'

// The remote effect journal (`.operations/remote-<sha256(todo id)>.json`) records GitHub requests
// before they are sent, so an interrupted call is recovered from its receipt and never redispatched.
// Core owns the format and its validation; writing (reserve/receive/link) stays with the MCP
// adapter that talks to GitHub. Readers here take no lock: the file is replaced atomically.

const text = z.string().min(1).max(65_536)
const identity = { execution_id: text.nullable(), repo: repositoryRefSchema }
export const remoteEffectRequestSchema = z.discriminatedUnion('kind', [
  z.object({ ...identity, kind: z.literal('pr'), payload: z.object({
    title: text, head: text, base: text, body: z.string().max(1_048_576), draft: z.boolean(),
  }).strict() }).strict(),
  z.object({ ...identity, kind: z.literal('claim'), payload: z.object({
    issue_number: z.number().int().positive(), marker: text, user: text,
    items: z.array(text).min(1).max(1024), body: z.string().max(1_048_576),
  }).strict() }).strict(),
])
export const remoteEffectReceiptSchema = z.object({ number: z.number().int().positive(), raw: z.record(z.unknown()) }).strict()
export const remoteEffectSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/), request: remoteEffectRequestSchema,
  state: z.enum(['pending', 'received', 'linked']), started_at: z.string().datetime(),
  receipt: remoteEffectReceiptSchema.nullable(),
}).strict()
export const remoteEffectJournalSchema = z.object({ version: z.literal(1), todo_id: text, effects: z.array(remoteEffectSchema).max(1024) }).strict()
export type RemoteEffectRequest = z.infer<typeof remoteEffectRequestSchema>
export type RemoteEffect = z.infer<typeof remoteEffectSchema>
export type RemoteEffectJournal = z.infer<typeof remoteEffectJournalSchema>
export const REMOTE_EFFECT_JOURNAL_MAX_BYTES = 8 * 1024 * 1024

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`).join(',')}}`
  return JSON.stringify(value)
}

export function remoteEffectId(todoId: string, request: RemoteEffectRequest): string {
  return createHash('sha256').update(`${todoId}\0${canonical(remoteEffectRequestSchema.parse(request))}`).digest('hex')
}

export function remoteEffectPaths(directory: string, todoId: string): { root: string, path: string } {
  const root = join(directory, '.operations')
  return { root, path: join(root, `remote-${createHash('sha256').update(todoId).digest('hex')}.json`) }
}

/** Read and fully validate one Todo's journal; a missing journal is an empty one. Throws on anything else. */
export function readRemoteEffectJournal(directory: string, todoId: string): RemoteEffectJournal {
  const { root, path } = remoteEffectPaths(directory, todoId)
  if (existsSync(root)) {
    const stat = lstatSync(root)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Remote effect directory must be a regular directory.')
  }
  if (!existsSync(path)) return { version: 1, todo_id: todoId, effects: [] }
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > REMOTE_EFFECT_JOURNAL_MAX_BYTES) throw new Error('Invalid remote effect journal.')
  const journal = remoteEffectJournalSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  if (journal.todo_id !== todoId || new Set(journal.effects.map(item => item.id)).size !== journal.effects.length) {
    throw new Error('Remote effect journal identity mismatch.')
  }
  for (const effect of journal.effects) {
    if (effect.id !== remoteEffectId(todoId, effect.request) || (effect.state === 'pending') !== (effect.receipt === null)) {
      throw new Error('Remote effect journal content mismatch.')
    }
    if (effect.receipt && effect.receipt.raw[effect.request.kind === 'pr' ? 'number' : 'id'] !== effect.receipt.number) {
      throw new Error('Remote receipt does not match its original result.')
    }
  }
  return journal
}

/** Unsettled effects (pending or received but not linked), as `suggestNext` pending input. */
export function unsettledRemoteEffects(directory: string, todoId: string): RemoteEffect[] {
  return readRemoteEffectJournal(directory, todoId).effects.filter(effect => effect.state !== 'linked')
}

/** Locked journal writes around remote calls; reads above take no lock. */
export class RemoteEffects {
  private path: string
  private root: string
  private directory: string
  private todoId: string
  constructor(directory: string, todoId: string) {
    this.directory = directory
    this.todoId = todoId
    const paths = remoteEffectPaths(directory, todoId)
    this.root = paths.root
    this.path = paths.path
  }

  private read(): RemoteEffectJournal { return readRemoteEffectJournal(this.directory, this.todoId) }

  private save(journal: RemoteEffectJournal) {
    const content = JSON.stringify(remoteEffectJournalSchema.parse(journal), null, 2)
    if (Buffer.byteLength(content) > REMOTE_EFFECT_JOURNAL_MAX_BYTES) throw new Error('Remote effect journal size limit exceeded; no new request admitted.')
    mkdirSync(this.root, { recursive: true })
    safeWriteFileSync(this.path, content)
  }

  list(): RemoteEffect[] { return withTodoLock(this.directory, () => this.read().effects) }

  find(request: RemoteEffectRequest): RemoteEffect | undefined {
    return this.list().find(effect => effect.id === remoteEffectId(this.todoId, request))
  }

  reserve(raw: RemoteEffectRequest): RemoteEffect {
    return withTodoLock(this.directory, () => {
      const request = remoteEffectRequestSchema.parse(raw)
      const journal = this.read()
      const id = remoteEffectId(this.todoId, request)
      if (journal.effects.some(effect => effect.id === id)) throw new Error('Remote request already admitted; recover its original result without redispatch.')
      if (journal.effects.some(effect => effect.state !== 'linked')) throw new Error('Unresolved remote effects must be recovered before another remote request.')
      const effect: RemoteEffect = { id, request, state: 'pending', started_at: new Date().toISOString(), receipt: null }
      journal.effects.push(effect)
      this.save(journal)
      return effect
    })
  }

  receive(id: string, number: number, raw: Record<string, unknown>): RemoteEffect {
    return withTodoLock(this.directory, () => {
      const journal = this.read()
      const effect = journal.effects.find(effect => effect.id === id)
      if (!effect) throw new Error('Unknown original remote effect.')
      const receipt = remoteEffectReceiptSchema.parse({ number, raw })
      if (raw[effect.request.kind === 'pr' ? 'number' : 'id'] !== number) throw new Error('Remote response identity mismatch.')
      if (effect.receipt) {
        if (effect.receipt.number !== number) throw new Error('Conflicting remote result identity.')
        return effect
      }
      effect.receipt = receipt
      effect.state = 'received'
      this.save(journal)
      return effect
    })
  }

  linked(id: string): void {
    withTodoLock(this.directory, () => {
      const journal = this.read()
      const effect = journal.effects.find(effect => effect.id === id)
      if (!effect?.receipt) throw new Error('Original remote receipt required before local linkage settlement.')
      if (effect.state === 'linked') return
      effect.state = 'linked'
      this.save(journal)
    })
  }
}

/** Called under the Todo mutex before releasing or replacing task ownership. */
export function assertRemoteEffectsSettled(directory: string, todoId: string | undefined): void {
  if (!todoId) return
  const pending = new RemoteEffects(directory, todoId).list().filter(effect => effect.state !== 'linked')
  if (pending.length) throw new Error(`Unresolved remote effects: ${pending.map(effect => `${effect.request.kind}:${effect.id}`).join(', ')}. Recover original results; do not redispatch.`)
}
