import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectDataRoot } from 'contribbot-core/repository/ref'
import { assertNoSymlinks } from 'contribbot-core/storage/paths'

/**
 * `~/.contribbot/app/server.json` tells local clients (desktop shell, Orca panel) where the
 * running app server is and which token it accepts. It is readable by the owner only.
 */
export interface ServerRecord {
  pid: number
  port: number
  url: string
  token: string
  started_at: string
}

export function appDirectory(root?: string): string {
  return join(projectDataRoot(root), 'app')
}

export function serverRecordPath(root?: string): string {
  return join(appDirectory(root), 'server.json')
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function readServerRecord(root?: string): ServerRecord | null {
  const path = serverRecordPath(root)
  assertNoSymlinks(path)
  let content: string
  try { content = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const value = JSON.parse(content) as Partial<ServerRecord> | null
  if (!value || typeof value !== 'object' || !Number.isInteger(value.pid) || !Number.isInteger(value.port)
    || typeof value.token !== 'string' || typeof value.url !== 'string' || typeof value.started_at !== 'string') {
    throw new Error(`Invalid app server record: ${path}. Remove it if no app server is running.`)
  }
  return value as ServerRecord
}

/** One app server per data directory; a record left by a dead process is replaced. */
export function assertNoRunningServer(root?: string): void {
  let record: ServerRecord | null
  try { record = readServerRecord(root) }
  catch { record = null }
  if (record && record.pid !== process.pid && isAlive(record.pid)) {
    throw new Error(`An app server for this data directory is already running (pid ${record.pid}, ${record.url}).`)
  }
}

export function writeServerRecord(record: ServerRecord, root?: string): void {
  const directory = appDirectory(root)
  assertNoSymlinks(directory)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory()) throw new Error(`Not a directory: ${directory}`)
  const path = serverRecordPath(root)
  assertNoSymlinks(path)
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  // writeFileSync keeps an existing file's mode; force owner-only either way.
  chmodSync(path, 0o600)
}

/** Removes the record only while it still describes this server. */
export function removeServerRecord(token: string, root?: string): void {
  let record: ServerRecord | null
  try { record = readServerRecord(root) }
  catch { return }
  if (record?.token === token) rmSync(serverRecordPath(root), { force: true })
}
