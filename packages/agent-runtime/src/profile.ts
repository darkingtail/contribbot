import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { acpInitialize, runAcpTurn } from './acp/client.js'
import { nativeBindings, providerRequiredFlags } from './providers.js'
import type { NativeAdapter } from './providers.js'
import { probeSandboxWrites } from './sandbox/probe.js'
import type { WriteProbe } from './sandbox/probe.js'
import { assertSandboxAvailable, expandHome, policyDigest, sandboxedLaunch } from './sandbox/srt.js'
import type { SandboxPolicy, SandboxSpec } from './sandbox/srt.js'
import { pipeTransport } from './transport.js'
import type { LaunchPlan, RuntimeOutcome, TurnControl } from './transport.js'

// Provider profiles (provider layer design §4–8, P1). The runtime turns one configured profile into
// a sandboxed launch and gathers evidence; it never decides whether that evidence is enough for a
// role. Runner applies Core's role table to the returned capabilities.

const execute = promisify(execFile)

export type ProviderRole = 'advisor' | 'analyst' | 'worker'

/** The fields of one `providers.yaml` profile the runtime needs. */
export interface ProfileSpec {
  id: string
  adapter: string
  executable: string
  args: readonly string[]
  env: readonly string[]
  writable_state: readonly string[]
  state_env?: string
  network_allow: readonly string[]
  node_env_proxy: boolean
  model?: string
  /** ACP worker only: session mode to use instead of `ROLE_MODES.worker`. */
  worker_mode?: string
}

export interface ProfileContext {
  sandbox: SandboxSpec
  /** contribbot data root; dedicated agent configuration lives under `<root>/agents/<profile>`. */
  data_root: string
  role: ProviderRole
  /** Worker only: the worktree the agent may write. */
  workspace?: string
  home?: string
}

export interface CapabilityEvidence {
  name: 'write_boundary' | 'network' | 'output' | 'workspace'
  value: string
  evidence: 'probed' | 'declared'
  digest: string
}

export interface ProviderBindingDescriptor {
  profile: string
  adapter: string
  executable: string
  executable_digest: string
  agent_version: string
  binding_version: '2'
  model: string | null
  protocol: 'acp' | 'native-oneshot'
  transport: 'acp-stdio' | 'pipe'
  execution_location: 'local'
  model_location: 'unknown'
  sandbox: { engine: 'srt', executable: string, executable_digest: string, policy_digest: string }
  capabilities: CapabilityEvidence[]
  read_boundary: 'credential_paths_denied'
  disclosure: string
  disclosure_digest: string
}

export interface ProfileInspection {
  binding: ProviderBindingDescriptor
  probe: WriteProbe
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

/** Variables every agent process may see. Credentials only arrive through a profile's `env` list. */
export const SYSTEM_ENV = [
  'PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL',
] as const

export async function executableDigest(executable: string): Promise<string> {
  if (!isAbsolute(executable) || /\.(?:cmd|bat|ps1)$/i.test(executable)) {
    throw new Error('Provider requires an absolute native executable, not a shell wrapper.')
  }
  const stat = lstatSync(executable)
  if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('Provider executable must be a regular file.')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(realpathSync(executable))) hash.update(chunk)
  return hash.digest('hex')
}

export function nativeAdapter(adapter: string): NativeAdapter | null {
  if (adapter === 'acp') return null
  const name = adapter.replace(/^native:/, '')
  if (!(name in nativeBindings)) throw new Error(`Unknown native adapter ${adapter}. Use "acp" or one of: ${Object.keys(nativeBindings).map(item => `native:${item}`).join(', ')}.`)
  return name as NativeAdapter
}

export function profileStateDirectory(dataRoot: string, profileId: string): string {
  return join(dataRoot, 'agents', profileId)
}

/** What the sandbox lets this profile write, read and reach. The digest binds disclosure and grants. */
export function profilePolicy(profile: ProfileSpec, context: ProfileContext): SandboxPolicy {
  const home = context.home
  const allow = [
    ...(profile.state_env ? [profileStateDirectory(context.data_root, profile.id)] : []),
    ...profile.writable_state.map(path => expandHome(path, home)),
    ...(context.role === 'worker' && context.workspace ? [context.workspace] : []),
  ]
  return {
    allow_write: [...new Set(allow)],
    deny_read: [...new Set(context.sandbox.deny_read.map(path => expandHome(path, home)))],
    allowed_domains: [...new Set([...context.sandbox.network_allow, ...profile.network_allow])],
    ...(context.sandbox.allow_local_ports ? { allow_local_ports: true } : {}),
  }
}

export function profileEnvironment(profile: ProfileSpec, context: ProfileContext, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const key of [...SYSTEM_ENV, ...profile.env]) if (source[key] !== undefined) result[key] = source[key]
  if (profile.state_env) result[profile.state_env] = profileStateDirectory(context.data_root, profile.id)
  if (profile.node_env_proxy) result.NODE_USE_ENV_PROXY = '1'
  result.CI = '1'
  result.NO_COLOR = '1'
  return result
}

function agentCommand(profile: ProfileSpec, model: string | null, cwd: string, env: NodeJS.ProcessEnv): LaunchPlan {
  const native = nativeAdapter(profile.adapter)
  const argv = native ? [...nativeBindings[native].argv({ model }), ...profile.args] : [...profile.args]
  return { executable: profile.executable, argv, cwd, env }
}

/** The session modes this profile asks for in a role, first match wins. */
export function sessionModes(profile: ProfileSpec, role: ProviderRole): readonly string[] {
  return role === 'worker' && profile.worker_mode ? [profile.worker_mode] : ROLE_MODES[role]
}

function workerModeLine(profile: ProfileSpec): string {
  return `Worker session mode: ${profile.worker_mode} (set in providers.yaml); the srt sandbox above is the only write and network boundary.`
}

export function profileDisclosure(input: {
  profile: ProfileSpec, role: ProviderRole, executable_digest: string, agent_version: string, model: string | null,
  policy: SandboxPolicy, policy_digest: string, sandbox_digest: string,
}): string {
  const { profile, policy } = input
  return [
    `Profile: ${profile.id}; adapter: ${profile.adapter}; agent version: ${input.agent_version}; executable SHA-256: ${input.executable_digest}; binding: 2.`,
    `Requested model: ${input.model ?? 'agent default (not independently verified)'}.`,
    `Role: ${input.role}. The agent runs inside the srt OS sandbox (SHA-256 ${input.sandbox_digest}); policy SHA-256: ${input.policy_digest}.`,
    `Writable: ${policy.allow_write.length ? policy.allow_write.join(', ') : 'nothing'}. Everything else is read-only for the agent and its child processes.`,
    `Network: only ${policy.allowed_domains.length ? policy.allowed_domains.join(', ') : 'no domains'} through the sandbox proxy.`
      + (policy.allow_local_ports ? ' Also every port on this machine\'s loopback (127.0.0.1), directly and unfiltered, including any local proxy that forwards traffic elsewhere.' : ''),
    `Not readable: ${policy.deny_read.length ? policy.deny_read.join(', ') : 'no paths'}. Other files this OS account can read remain readable.`,
    'The agent may send what it reads to its remote model service. Selected packets are not a confidentiality boundary.',
    ...(input.role === 'worker' && profile.worker_mode ? [workerModeLine(profile)] : []),
    'Permission, file and terminal requests from the agent are refused by contribbot.',
    'Advice is not acceptance, evidence, permission or a Todo completion decision. No automatic retry or provider fallback.',
  ].join('\n')
}

async function agentVersion(profile: ProfileSpec, launch: (command: LaunchPlan) => LaunchPlan, scratch: string, env: NodeJS.ProcessEnv): Promise<string> {
  const native = nativeAdapter(profile.adapter)
  if (!native) {
    const info = await acpInitialize(launch({ executable: profile.executable, argv: [...profile.args], cwd: scratch, env }))
    return [info.agent_name, info.agent_version].filter(Boolean).join(' ') || 'unreported'
  }
  const options = { env, windowsHide: true, shell: false as const, cwd: scratch, timeout: 10_000, maxBuffer: 256 * 1024, encoding: 'utf8' as const }
  const version = launch({ executable: profile.executable, argv: ['--version'], cwd: scratch, env })
  const helpArgs = native === 'codex' ? ['exec', '--help'] : ['--help']
  const help = launch({ executable: profile.executable, argv: helpArgs, cwd: scratch, env })
  const versionText = (await execute(version.executable, version.argv, { ...options, env: version.env })).stdout.trim()
  const helpText = (await execute(help.executable, help.argv, { ...options, env: help.env })).stdout
  const missing = providerRequiredFlags[native].filter(flag => !helpText.includes(flag))
  if (missing.length) throw new Error(`Provider unavailable: missing required flags ${missing.join(', ')}.`)
  return versionText || 'unreported'
}

/**
 * How the caller treats the agent's reply. `structured_validated` is claimed by a caller that checks
 * the reply against a JSON Schema and treats a mismatch as failure (Runner `provider exec
 * --output-schema`); ACP has no native schema output, so the runtime itself only promises text.
 */
export type OutputHandling = 'text' | 'structured_validated'

/**
 * Session modes a role asks the agent for, in order. Read-only roles want "never ask"; a worker wants
 * file edits accepted without asking. Permission requests that still arrive are refused either way;
 * the OS sandbox, not the mode, is the write boundary.
 */
/**
 * Session modes per role, first match wins; a turn whose agent offers none of them is refused.
 * Measured 2026-12-14: claude-agent-acp 0.117.1 offers default/acceptEdits/plan/auto/bypassPermissions
 * (default "auto"); codex-acp 2.14.1 offers read-only/workspace-write/agent/agent-full-access (default
 * "agent"). The client refuses every permission request, so a mode that asks before acting ("default",
 * "read-only") behaves as dontAsk. `autoEdit` (Gemini) is still unverified.
 */
export const ROLE_MODES: Readonly<Record<ProviderRole, readonly string[]>> = {
  advisor: ['dontAsk', 'default', 'read-only'],
  analyst: ['dontAsk', 'default', 'read-only'],
  worker: ['acceptEdits', 'workspace-write', 'autoEdit'],
}

/**
 * Native one-shot adapters launch the agent as a read-only advisor (Claude with no tools, Codex with
 * its own read-only sandbox), so they never edit a workspace even where the OS sandbox would allow it.
 * They report `workspace: none`, and the worker role (which needs `cwd`) refuses them before any run.
 */
function capabilities(
  context: ProfileContext, probe: WriteProbe, policyDigestValue: string, output: OutputHandling, native: boolean,
): CapabilityEvidence[] {
  const worker = context.role === 'worker'
  return [
    {
      name: 'write_boundary', evidence: 'probed', digest: probe.digest,
      value: probe.verified ? (worker ? 'workspace_write' : 'os_sandbox_readonly') : 'unconfined',
    },
    { name: 'network', value: context.sandbox.allow_local_ports ? 'model_api_and_local_ports' : 'model_api_only', evidence: 'declared', digest: policyDigestValue },
    { name: 'output', value: output, evidence: 'declared', digest: policyDigestValue },
    { name: 'workspace', value: worker && !native ? 'cwd' : 'none', evidence: 'declared', digest: policyDigestValue },
  ]
}

/** Prepare the per-profile state directory so the sandbox can bind it. */
/**
 * The profile's own state directory is created here. Declared `writable_state` paths are not: they
 * may be files or directories the agent owns, so guessing the kind could break the agent. A missing
 * one is refused up front, because the macOS sandbox does not let the agent create it either and the
 * agent would fail later with an unexplained "Operation not permitted".
 */
function ensureState(profile: ProfileSpec, context: ProfileContext) {
  if (profile.state_env) mkdirSync(profileStateDirectory(context.data_root, profile.id), { recursive: true, mode: 0o700 })
  const missing = profile.writable_state.map(path => expandHome(path, context.home)).filter(path => !existsSync(path))
  if (missing.length) {
    throw new Error(`Provider unavailable: writable_state ${missing.join(', ')} does not exist. The sandbox cannot let the agent create it; run the agent once outside contribbot (or create it yourself) and retry. No model call was made.`)
  }
}

/**
 * Inspect one profile on this machine: fingerprint the agent and the sandbox, probe the sandbox
 * with real writes, and ask the agent for its version without creating a session.
 */
export async function inspectProfile(
  profile: ProfileSpec, context: ProfileContext, model?: string, options: { output?: OutputHandling } = {},
): Promise<ProfileInspection> {
  assertSandboxAvailable(context.sandbox)
  if (model !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) throw new Error('Invalid model identifier.')
  nativeAdapter(profile.adapter)
  ensureState(profile, context)
  const executable = realpathSync(profile.executable)
  const fingerprint = await executableDigest(executable)
  const sandboxDigest = await executableDigest(context.sandbox.executable)
  const policy = profilePolicy(profile, context)
  const digestOfPolicy = policyDigest(policy)
  const env = profileEnvironment(profile, context)
  const probe = await probeSandboxWrites(context.sandbox, policy, context.role === 'worker' ? 'workspace' : 'readonly', digestOfPolicy, env)
  const scratch = mkdtempSync(join(tmpdir(), 'contribbot-inspect-'))
  const directories: string[] = [scratch]
  try {
    const launch = (command: LaunchPlan) => {
      const wrapped = sandboxedLaunch(context.sandbox, policy, command)
      directories.push(wrapped.directory)
      return wrapped.plan
    }
    const version = probe.verified ? await agentVersion({ ...profile, executable }, launch, scratch, env) : 'not started: sandbox probe failed'
    const chosenModel = model ?? profile.model ?? null
    const native = nativeAdapter(profile.adapter)
    const disclosure = profileDisclosure({
      profile, role: context.role, executable_digest: fingerprint, agent_version: version, model: chosenModel,
      policy, policy_digest: digestOfPolicy, sandbox_digest: sandboxDigest,
    })
    return {
      probe,
      binding: {
        profile: profile.id, adapter: profile.adapter, executable, executable_digest: fingerprint,
        agent_version: version, binding_version: '2', model: chosenModel,
        protocol: native ? 'native-oneshot' : 'acp', transport: native ? 'pipe' : 'acp-stdio',
        execution_location: 'local', model_location: 'unknown',
        sandbox: { engine: 'srt', executable: context.sandbox.executable, executable_digest: sandboxDigest, policy_digest: digestOfPolicy },
        capabilities: capabilities(context, probe, digestOfPolicy, options.output ?? 'text', native !== null),
        read_boundary: 'credential_paths_denied',
        disclosure, disclosure_digest: sha256(disclosure),
      },
    }
  }
  finally { for (const directory of directories) rmSync(directory, { recursive: true, force: true }) }
}

export interface ProviderPreparation {
  directory: string | null
  capability: { verified: boolean, reason: string, digest: string } | null
  cleanup?: () => void
}

export type PreparedProviderRun = {
  status: 'blocked'
  preparations: ProviderPreparation[]
  reason: string
} | {
  status: 'ready'
  preparations: ProviderPreparation[]
  run(input: string, control: TurnControl): Promise<RuntimeOutcome>
}

/** The exact profile, agent and sandbox that were authorized must still be what will run. */
export async function verifyProfileBinding(binding: ProviderBindingDescriptor, profile: ProfileSpec, context: ProfileContext): Promise<void> {
  if (binding.profile !== profile.id || binding.adapter !== profile.adapter) {
    throw new Error('Provider profile changed after authorization. Obtain a new preview.')
  }
  if (realpathSync(profile.executable) !== binding.executable || await executableDigest(binding.executable) !== binding.executable_digest) {
    throw new Error('Provider executable changed after authorization. Obtain a new preview.')
  }
  if (context.sandbox.executable !== binding.sandbox.executable
    || await executableDigest(context.sandbox.executable) !== binding.sandbox.executable_digest) {
    throw new Error('Sandbox executable changed after authorization. Obtain a new preview.')
  }
  if (policyDigest(profilePolicy(profile, context)) !== binding.sandbox.policy_digest) {
    throw new Error('Sandbox policy changed after authorization (writable paths, network or denied reads). Obtain a new preview.')
  }
  if (context.role === 'worker' && binding.disclosure.includes('Worker session mode:') !== Boolean(profile.worker_mode)
    || (profile.worker_mode && context.role === 'worker' && !binding.disclosure.includes(workerModeLine(profile)))) {
    throw new Error('Worker session mode changed after authorization. Obtain a new preview.')
  }
}

/** Probe again for this run, then offer exactly one sandboxed turn. A failed probe never starts the agent. */
export async function prepareProfileRun(binding: ProviderBindingDescriptor, profile: ProfileSpec, context: ProfileContext): Promise<PreparedProviderRun> {
  assertSandboxAvailable(context.sandbox)
  ensureState(profile, context)
  const policy = profilePolicy(profile, context)
  const env = profileEnvironment(profile, context)
  const probe = await probeSandboxWrites(context.sandbox, policy, context.role === 'worker' ? 'workspace' : 'readonly', binding.sandbox.policy_digest, env)
  const capability = { verified: probe.verified, reason: probe.reason, digest: probe.digest }
  const preparations: ProviderPreparation[] = [{ directory: null, capability }]
  if (!probe.verified) {
    return { status: 'blocked', preparations, reason: `Provider unavailable: ${probe.reason} Probe digest: ${probe.digest}. No model call was made.` }
  }
  const cwd = context.role === 'worker' && context.workspace ? context.workspace : mkdtempSync(join(tmpdir(), 'contribbot-advisor-'))
  const scratch = cwd === context.workspace ? null : cwd
  const launch = sandboxedLaunch(context.sandbox, policy, agentCommand({ ...profile, executable: binding.executable }, binding.model, cwd, env))
  preparations.push({
    directory: scratch, capability,
    cleanup: () => {
      rmSync(launch.directory, { recursive: true, force: true })
      if (scratch) rmSync(scratch, { recursive: true, force: true })
    },
  })
  const native = nativeAdapter(profile.adapter)
  return {
    status: 'ready', preparations,
    run: (input, control) => native
      ? pipeTransport.run(launch.plan, input, nativeBindings[native], control)
      : runAcpTurn(launch.plan, input, { preferred_modes: sessionModes(profile, context.role) }, control),
  }
}
