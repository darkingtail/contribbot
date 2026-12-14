import { spawnSync } from 'node:child_process'

/**
 * Global options for read-only Git inspection. `--no-lazy-fetch` exists only from Git 2.44; macOS
 * ships Apple Git 2.39, which rejects the whole command for an unknown option. Without the flag a
 * partial clone could try to fetch a missing object, but every caller also sets
 * `GIT_ALLOW_PROTOCOL=''`, so that fetch is refused and the call fails instead of reaching a remote.
 */
export function readOnlyGitOptions(supportsNoLazyFetch = noLazyFetchSupported()): string[] {
  return [
    '--no-optional-locks', ...(supportsNoLazyFetch ? ['--no-lazy-fetch'] : []), '--no-replace-objects',
    '-c', 'core.fsmonitor=false',
  ]
}

let supported: boolean | undefined

function noLazyFetchSupported(): boolean {
  if (supported === undefined) {
    const result = spawnSync(process.platform === 'win32' ? 'git.exe' : 'git', ['--no-lazy-fetch', '--version'], {
      windowsHide: true, timeout: 10_000, stdio: ['ignore', 'ignore', 'ignore'],
    })
    supported = !result.error && result.status === 0
  }
  return supported
}

let version: [number, number] | null | undefined

/** The installed Git's major.minor, or null when it cannot be read. */
export function gitVersion(): [number, number] | null {
  if (version === undefined) {
    const result = spawnSync(process.platform === 'win32' ? 'git.exe' : 'git', ['--version'], {
      encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const match = /git version (\d+)\.(\d+)/.exec(result.stdout ?? '')
    version = match ? [Number(match[1]), Number(match[2])] : null
  }
  return version
}

/**
 * `git var GIT_ATTR_SYSTEM` / `GIT_ATTR_GLOBAL` (Git 2.42) are the only way to learn which system and
 * global attribute files Git applies. Older Git (Apple Git 2.39 on macOS) cannot report them, and
 * guessing would break "complete observation or no conclusion", so conversion-based delivery checks
 * refuse with a clear reason instead.
 */
export function requireAttributeSourceGit(installed = gitVersion()): void {
  if (installed && (installed[0] > 2 || (installed[0] === 2 && installed[1] >= 42))) return
  throw new Error(`Comparing converted content needs Git 2.42 or newer to locate attribute files (found ${
    installed ? installed.join('.') : 'unknown'}). Install a newer Git (for example Homebrew git) and retry; no delivery conclusion is available.`)
}
