import { lstatSync } from 'node:fs'
import { join, parse, resolve } from 'node:path'

export function assertNoSymlinks(path: string): void {
  const absolute = resolve(path)
  let current = parse(absolute).root
  for (const part of absolute.slice(current.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error(`Path contains a symbolic link: ${current}`)
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

const SAFE_SEGMENT = /^[\w][\w.\-]*$/

export function validatePathSegment(segment: string): string {
  const trimmed = segment.trim()
  if (!trimmed || !SAFE_SEGMENT.test(trimmed)) {
    throw new Error(`Invalid path segment: "${segment}"`)
  }
  return trimmed
}
