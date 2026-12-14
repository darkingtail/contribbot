import { lstatSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse, resolve, sep } from 'node:path'

function comparable(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** `ancestor` is `path` itself or one of its parent folders. */
function isAncestorOrSelf(ancestor: string, path: string): boolean {
  const a = comparable(ancestor)
  const p = comparable(path)
  return p === a || p.startsWith(a.endsWith(sep) ? a : a + sep)
}

/**
 * Links that the operating system or the user's own setup put above contribbot's folders, not links
 * planted inside them. macOS links /var, /tmp and /etc to /private/..., so the temporary folder and
 * anything under it sit behind a link; a home folder may be linked to another disk.
 */
function trustedLink(current: string): boolean {
  if ([homedir(), tmpdir()].some(base => isAncestorOrSelf(current, base))) return true
  if (process.platform === 'win32') return false
  // Created by root in a folder only root can change: an operating-system link (macOS /var, /tmp).
  const link = lstatSync(current)
  const parent = statSync(dirname(current))
  return link.uid === 0 && parent.uid === 0 && (parent.mode & 0o022) === 0
}

/**
 * Refuses a path that passes through a symbolic link (or junction), so a link planted in contribbot
 * data or a workspace cannot redirect a read or write elsewhere. Links that lead to the home or
 * temporary folder, or that the operating system owns, are part of the machine and are allowed.
 */
export function assertNoSymlinks(path: string): void {
  const absolute = resolve(path)
  let current = parse(absolute).root
  for (const part of absolute.slice(current.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink() && !trustedLink(current)) {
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
