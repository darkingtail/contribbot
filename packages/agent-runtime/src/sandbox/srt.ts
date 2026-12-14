import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LaunchPlan } from '../transport.js'

// OS sandbox through sandbox-runtime (`srt`), provider layer design §3 and P1 findings F2, F3, F7.
// srt confines writes and network for the whole process tree; reads are allowed except deny-listed paths.

export interface SandboxSpec {
  engine: 'srt'
  /** Absolute path of the srt executable. */
  executable: string
  network_allow: readonly string[]
  deny_read: readonly string[]
  /** srt `allowLocalBinding`: every loopback port, directly. Off unless the user's providers.yaml sets it. */
  allow_local_ports?: boolean
}

export interface SandboxPolicy {
  /** Directories writable inside the sandbox. Everything else is read-only. */
  allow_write: string[]
  deny_read: string[]
  allowed_domains: string[]
  allow_local_ports?: boolean
}

/** srt settings file content. Stable key order: its digest binds disclosure and authorization. */
export function srtSettings(policy: SandboxPolicy) {
  return {
    // The key is left out when off, so the digests of existing policies (and grants bound to them) stay valid.
    network: {
      allowedDomains: [...policy.allowed_domains].sort(), deniedDomains: [] as string[],
      ...(policy.allow_local_ports ? { allowLocalBinding: true } : {}),
    },
    filesystem: { denyRead: [...policy.deny_read].sort(), allowWrite: [...policy.allow_write].sort(), denyWrite: [] as string[] },
  }
}

export function policyDigest(policy: SandboxPolicy): string {
  return createHash('sha256').update(JSON.stringify(srtSettings(policy))).digest('hex')
}

export function expandHome(path: string, home = homedir()): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}

/**
 * A short directory for srt's own sockets. srt listens on a Unix socket under TMPDIR, and socket
 * paths over about 108 bytes fail with `listen EINVAL` (F3).
 */
export function shortTempRoot(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env.XDG_RUNTIME_DIR, process.platform === 'win32' ? undefined : '/tmp', tmpdir()]
  for (const candidate of candidates) {
    if (!candidate || candidate.length > 40) continue
    try { if (statSync(candidate).isDirectory()) return candidate }
    catch { /* try the next candidate */ }
  }
  return tmpdir()
}

export interface SandboxedLaunch {
  plan: LaunchPlan
  settings_path: string
  /** Directory holding the settings file and srt's sockets; remove after the run. */
  directory: string
}

/**
 * Wrap one command in srt. The `--` is mandatory: without it srt parses agent arguments such as
 * `-c` as its own options, and `-c` runs a shell command (F2).
 */
export function sandboxedLaunch(sandbox: SandboxSpec, policy: SandboxPolicy, command: LaunchPlan): SandboxedLaunch {
  const directory = mkdtempSync(join(shortTempRoot(command.env), 'cb-srt-'))
  const settingsPath = join(directory, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify(srtSettings(policy)), { mode: 0o600 })
  return {
    directory, settings_path: settingsPath,
    plan: {
      executable: sandbox.executable,
      argv: ['--settings', settingsPath, '--', command.executable, ...command.argv],
      cwd: command.cwd,
      env: { ...command.env, TMPDIR: directory },
    },
  }
}

export function assertSandboxAvailable(sandbox: SandboxSpec): void {
  if (sandbox.engine !== 'srt') throw new Error(`Unsupported sandbox engine ${String(sandbox.engine)}.`)
  if (!existsSync(sandbox.executable)) {
    throw new Error(`Sandbox executable ${sandbox.executable} does not exist. Install sandbox-runtime and set sandbox.executable; no agent runs unsandboxed.`)
  }
}
