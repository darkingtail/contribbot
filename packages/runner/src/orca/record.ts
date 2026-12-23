import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeWriteFileSync, validatePathSegment } from 'contribbot-core'
import { assertNoSymlinks } from 'contribbot-core/storage/paths'
import { z } from 'zod'

const text = z.string().min(1).max(16_384)
const at = z.string().datetime()

/**
 * What contribbot asked Orca to do, saved before each request. `creating` and `starting` mean the
 * request was sent and its result is not known yet, including after a crash. `refused` means Orca
 * confirmed that nothing was created.
 */
const launchRecordSchema = z.object({
  version: z.literal(1),
  todo_id: text, execution_id: text, plan_digest: z.string().regex(/^[a-f0-9]{64}$/),
  repository: text, base: text, base_commit: z.string().regex(/^[a-f0-9]{40,64}$/),
  agent: text, owner: text,
  marker: z.string().regex(/^[a-f0-9]{16}$/), name: text,
  stage: z.enum(['creating', 'refused', 'created', 'starting', 'started']),
  worktree: text.nullable(),
  start: z.object({
    operation_id: text, runtime_id: text.nullable(), prompt: text, decision: text, at,
  }).strict().nullable(),
  abandoned: z.array(z.object({ kind: z.enum(['worktree', 'start']), id: text, decision: text, at }).strict()),
  created_at: at, updated_at: at,
}).strict()

export type LaunchRecord = z.infer<typeof launchRecordSchema>

function recordPath(directory: string, executionId: string): string {
  return join(directory, 'workspace-launch', `${validatePathSegment(executionId)}.json`)
}

export function readLaunchRecord(directory: string, todoId: string, executionId: string): LaunchRecord | null {
  const path = recordPath(directory, executionId)
  assertNoSymlinks(path)
  if (!existsSync(path)) return null
  if (!lstatSync(path).isFile()) throw new Error(`Invalid launch record: ${path}.`)
  const record = launchRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  if (record.todo_id !== todoId || record.execution_id !== executionId) throw new Error('Launch record belongs to another Todo execution.')
  return record
}

/** Callers hold the project lock. */
export function writeLaunchRecord(directory: string, record: LaunchRecord): LaunchRecord {
  const path = recordPath(directory, record.execution_id)
  const next = launchRecordSchema.parse({ ...record, updated_at: new Date().toISOString() })
  assertNoSymlinks(path)
  mkdirSync(join(directory, 'workspace-launch'), { recursive: true })
  safeWriteFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
  return next
}
