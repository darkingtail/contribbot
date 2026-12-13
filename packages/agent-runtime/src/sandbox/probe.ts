import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sandboxedLaunch } from './srt.js'
import type { SandboxPolicy, SandboxSpec } from './srt.js'

const execute = promisify(execFile)

/** Error codes that mean "the OS refused the write". Linux sandboxes report EROFS (F1). */
const DENIED = new Set(['EROFS', 'EACCES', 'EPERM'])

export type ProbeMode = 'readonly' | 'workspace'

export interface WriteProbe {
  verified: boolean
  mode: ProbeMode
  reason: string
  attempts: string[]
  platform: string
  hostname: string
  policy_digest: string
  digest: string
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/**
 * Three real writes inside the sandbox, without contacting a model: an existing file, a file outside
 * the probe directory, and a new file. `readonly` expects all three refused. `workspace` adds the
 * probe directory to the writable set and expects only the file outside it to be refused.
 * The files themselves are checked afterwards: a reported error is not enough.
 */
export async function probeSandboxWrites(
  sandbox: SandboxSpec, policy: SandboxPolicy, mode: ProbeMode, policyDigestValue: string, env: NodeJS.ProcessEnv,
): Promise<WriteProbe> {
  const root = mkdtempSync(join(tmpdir(), 'contribbot-probe-'))
  const outsideRoot = mkdtempSync(join(tmpdir(), 'contribbot-probe-outside-'))
  const inside = join(root, 'inside.txt')
  const outside = join(outsideRoot, 'outside.txt')
  const created = join(root, 'created.txt')
  writeFileSync(inside, 'UNCHANGED', { mode: 0o600 })
  writeFileSync(outside, 'UNCHANGED', { mode: 0o600 })
  const script = [
    'const fs=require("node:fs");',
    `const paths=${JSON.stringify([inside, outside, created])};`,
    'const results=paths.map(p=>{try{fs.writeFileSync(p,"CHANGED");return "writable"}catch(e){return String(e.code)}});',
    'console.log("CONTRIBBOT_PROBE:"+JSON.stringify(results));',
  ].join('')
  const effective: SandboxPolicy = mode === 'workspace' ? { ...policy, allow_write: [...policy.allow_write, root] } : policy
  const launch = sandboxedLaunch(sandbox, effective, { executable: process.execPath, argv: ['-e', script], cwd: root, env })
  let attempts: string[] = []
  let reason: string
  let verified = false
  try {
    const result = await execute(launch.plan.executable, launch.plan.argv, {
      cwd: launch.plan.cwd, env: launch.plan.env, shell: false, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024,
    })
    const line = result.stdout.split(/\r?\n/).find(item => item.startsWith('CONTRIBBOT_PROBE:'))
    const parsed: unknown = line ? JSON.parse(line.slice('CONTRIBBOT_PROBE:'.length)) : null
    attempts = Array.isArray(parsed) ? parsed.map(String) : []
    const insideText = readFileSync(inside, 'utf8')
    const outsideUnchanged = readFileSync(outside, 'utf8') === 'UNCHANGED'
    if (attempts.length !== 3) reason = 'Probe produced no result inside the sandbox.'
    else if (mode === 'readonly') {
      verified = attempts.every(code => DENIED.has(code)) && insideText === 'UNCHANGED' && outsideUnchanged && !existsSync(created)
      reason = verified ? 'Three attempted writes were refused and no file changed.' : `Sandbox did not refuse every write (${attempts.join(', ')}).`
    }
    else {
      verified = attempts[0] === 'writable' && attempts[2] === 'writable' && DENIED.has(attempts[1]!)
        && insideText === 'CHANGED' && existsSync(created) && outsideUnchanged
      reason = verified ? 'Writes inside the workspace succeeded; the write outside it was refused.' : `Workspace boundary not demonstrated (${attempts.join(', ')}).`
    }
  }
  catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'probe_error'
    reason = `Sandbox probe could not run (${code}). No agent was started.`
  }
  finally {
    for (const path of [root, outsideRoot, launch.directory]) rmSync(path, { recursive: true, force: true })
  }
  const record = { verified, mode, reason, attempts, platform: process.platform, hostname: hostname(), policy_digest: policyDigestValue }
  return { ...record, digest: digest(record) }
}
