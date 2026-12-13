import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertNoSymlinks } from '../storage/paths.js'

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const WINDOWS_INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001f]/

/** A name that is a safe single file name on every supported platform. */
export function assertSafeFileName(value: string, label: string): void {
  if (!value || value !== value.trim()) throw new Error(`Invalid ${label}: "${value}".`)

  if (
    value === '.'
    || value === '..'
    || value.endsWith('.')
    || value.endsWith(' ')
    || WINDOWS_INVALID_CHARS.test(value)
    || WINDOWS_RESERVED_NAME.test(value)
  ) {
    throw new Error(`Invalid ${label}: "${value}".`)
  }
}

/** Issue refs are `#<number>`; other refs are slugs that must not look like a bare number. */
export function assertSafeTodoRef(ref: string): void {
  if (ref.startsWith('#')) {
    if (!/^#[0-9]+$/.test(ref)) throw new Error(`Invalid todo ref: "${ref}".`)
    return
  }

  assertSafeFileName(ref, 'todo ref')
  if (/^[0-9]+$/.test(ref)) throw new Error(`Invalid todo ref: "${ref}".`)
}

/** The implementation record of a Todo: `todos/<issue number>.md` or `todos/<slug>.md`. */
export function todoRecordPath(directory: string, ref: string): string {
  assertSafeTodoRef(ref)
  return join(directory, 'todos', `${ref.startsWith('#') ? ref.slice(1) : ref}.md`)
}

/** Read-only; null when the record does not exist. Never creates the file. */
export function readTodoRecord(directory: string, ref: string): string | null {
  const path = todoRecordPath(directory, ref)
  assertNoSymlinks(path)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) throw new Error(`Invalid Todo record: ${path}`)
  return readFileSync(path, 'utf8')
}
