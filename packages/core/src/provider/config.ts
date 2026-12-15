import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { projectDataRoot } from '../repository/ref.js'

// Provider layer (docs/plans/2026-12-04-provider-layer-design.md §4–6, P1).
// Core owns the configuration contract and the role requirement table. It never names an agent,
// starts a process or probes a sandbox: the runtime gathers evidence, Core decides whether it suffices.

export const PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const profileIdSchema = z.string().regex(PROFILE_ID, 'Profile id must match ^[a-z0-9][a-z0-9._-]{0,63}$.')

export const PROVIDER_ROLES = ['advisor', 'analyst', 'worker'] as const
export type ProviderRole = typeof PROVIDER_ROLES[number]

/** Native one-shot adapters stay as a P1 control group; P2 removes them and leaves `acp` only. */
export const providerAdapterSchema = z.string().regex(/^(?:acp|native:[a-z0-9][a-z0-9-]{0,31})$/,
  'Adapter must be "acp" or "native:<name>".')

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
const DOMAIN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
/**
 * An IPv4 literal with one port, e.g. a local BYOK proxy at `127.0.0.1:15721`. srt treats a literal
 * entry as an explicit choice that opens exactly that address and port (its resolved-address guard
 * otherwise refuses loopback), so the port is required: a bare IP would open every port.
 */
const ADDRESS_PORT = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d):(?:[1-9]\d{0,4})$/
// A name whose last label is all digits is an IP address in disguise; it goes through ADDRESS_PORT.
const domain = z.string().refine(value => (DOMAIN.test(value) && /[a-z]/i.test(value.slice(value.lastIndexOf('.') + 1)))
  || (ADDRESS_PORT.test(value) && Number(value.slice(value.lastIndexOf(':') + 1)) <= 65535),
'Network entries are domain names (optionally starting with "*.") or an IPv4 address with a port, such as 127.0.0.1:15721.')
const statePath = z.string().min(1).max(4096).refine(value => isAbsolute(value) || value.startsWith('~/'),
  'writable_state entries must be absolute or start with "~/".')

const profileSchema = z.object({
  adapter: providerAdapterSchema.default('acp'),
  executable: z.string().min(1).max(4096)
    .refine(isAbsolute, 'executable must be an absolute path.')
    .refine(value => !/\.(?:cmd|bat|ps1)$/i.test(value), 'executable must be a native program, not a shell wrapper.'),
  /** Appended after the adapter's own arguments; sandbox and protocol arguments are not overridable. */
  args: z.array(z.string().max(4096)).max(64).default([]),
  /** Variable names passed through from the caller's environment. Values never live in this file. */
  env: z.array(envName).max(32).default([]),
  /** Directories the agent must write while running (session metadata, caches). */
  writable_state: z.array(statePath).max(16).default([]),
  /**
   * Name of the variable that points the agent at its own configuration directory. When set, the
   * runtime gives the profile a dedicated directory under the data root instead of the user's own.
   */
  state_env: envName.optional(),
  /** Extra domains this profile may reach, on top of `sandbox.network_allow`. */
  network_allow: z.array(domain).max(32).default([]),
  /** The agent is a Node program that only uses the sandbox proxy when told to. */
  node_env_proxy: z.boolean().default(false),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/).optional(),
  /**
   * ACP only: the session mode used when this profile is the worker, instead of the built-in list. For
   * an agent whose own sandbox cannot start inside srt (Codex on macOS asks approval for every command
   * there), name its full-access mode so srt alone bounds the worker. Shown in the disclosure.
   */
  worker_mode: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/).optional(),
}).strict().refine(profile => !profile.worker_mode || profile.adapter === 'acp', 'worker_mode applies only to adapter "acp".')

const sandboxSchema = z.object({
  engine: z.literal('srt'),
  executable: z.string().min(1).max(4096).refine(isAbsolute, 'sandbox.executable must be an absolute path.'),
  network_allow: z.array(domain).max(64).default([]),
  /** Paths the agent must not read even though the sandbox allows reads by default. */
  deny_read: z.array(statePath).max(64).default([]),
  /**
   * srt `allowLocalBinding`: the agent may connect to every port on this machine's loopback, directly,
   * not through the filtering proxy. Needed for a local BYOK proxy (such as cc-switch) that only
   * accepts requests addressed to 127.0.0.1. Off by default; only the user's own providers.yaml sets it.
   */
  allow_local_ports: z.boolean().default(false),
}).strict()

export const providersConfigSchema = z.object({
  version: z.literal(1),
  sandbox: sandboxSchema,
  profiles: z.record(profileIdSchema, profileSchema).refine(value => Object.keys(value).length <= 32, 'At most 32 profiles.'),
  roles: z.object({
    advisor: profileIdSchema.optional(),
    analyst: profileIdSchema.optional(),
    worker: profileIdSchema.optional(),
  }).strict().default({}),
}).strict().superRefine((value, context) => {
  for (const role of PROVIDER_ROLES) {
    const id = value.roles[role]
    if (id && !value.profiles[id]) context.addIssue({ code: 'custom', path: ['roles', role], message: `Role ${role} names unknown profile ${id}.` })
  }
})

export type ProviderProfile = z.infer<typeof profileSchema>
export type ProvidersConfig = z.infer<typeof providersConfigSchema>
export type SandboxConfig = ProvidersConfig['sandbox']

/** Credential locations no profile may read, whatever its own configuration says. */
export const DEFAULT_DENY_READ = ['~/.ssh', '~/.gnupg', '~/.aws', '~/.config/gh', '~/.netrc', '~/.docker/config.json', '~/.kube'] as const

export function providersConfigPath(root?: string): string {
  return join(projectDataRoot(root), 'providers.yaml')
}

export class ProvidersConfigMissingError extends Error {
  readonly path: string

  constructor(path: string) {
    super(`No provider configuration at ${path}. Create it (see docs/plans/2026-12-04-provider-layer-design.md §6); no agent is chosen automatically.`)
    this.path = path
  }
}

export function parseProvidersConfig(text: string, label = 'providers.yaml'): ProvidersConfig {
  const document = parseDocument(text, { uniqueKeys: true })
  const problem = document.errors[0] ?? document.warnings[0]
  if (problem) throw new Error(`Invalid ${label}: ${problem.message}`)
  const parsed = providersConfigSchema.safeParse(document.toJS({ maxAliasCount: 0 }))
  if (!parsed.success) {
    throw new Error(`Invalid ${label}: ${parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`)
  }
  return parsed.data
}

export function readProvidersConfig(root?: string): ProvidersConfig {
  const path = providersConfigPath(root)
  if (!existsSync(path)) throw new ProvidersConfigMissingError(path)
  return parseProvidersConfig(readFileSync(path, 'utf8'), path)
}

export function expandHome(path: string, home: string = homedir()): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}

/** The profile for a role: an explicit id wins, otherwise the configured default. Never a fallback. */
export function selectProfile(config: ProvidersConfig, role: ProviderRole, explicit?: string): { id: string, profile: ProviderProfile } {
  const id = explicit ?? config.roles[role]
  if (!id) throw new Error(`No profile chosen for role ${role}. Pass --profile or set roles.${role} in providers.yaml.`)
  const profile = config.profiles[profileIdSchema.parse(id)]
  if (!profile) throw new Error(`Unknown provider profile ${id}.`)
  return { id, profile }
}

// §4 capability model. Values are ordered strongest first; a requirement names the values it accepts.
export const CAPABILITY_VALUES = {
  write_boundary: ['os_sandbox_readonly', 'client_denied', 'workspace_write', 'unconfined'],
  network: ['model_api_only', 'model_api_and_local_ports', 'unconfined'],
  output: ['structured_validated', 'text'],
  workspace: ['cwd', 'none'],
} as const
export type CapabilityName = keyof typeof CAPABILITY_VALUES
export const CAPABILITY_NAMES = Object.keys(CAPABILITY_VALUES) as CapabilityName[]

export const capabilitySchema = z.object({
  name: z.enum(['write_boundary', 'network', 'output', 'workspace']),
  value: z.string(),
  /** `probed` came from running something on this machine; `declared` is the adapter's word. */
  evidence: z.enum(['probed', 'declared']),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((item, context) => {
  if (!(CAPABILITY_VALUES[item.name] as readonly string[]).includes(item.value)) {
    context.addIssue({ code: 'custom', path: ['value'], message: `Unknown ${item.name} value ${item.value}.` })
  }
})

export interface CapabilityEvidenceItem {
  name: CapabilityName
  value: string
  evidence: 'probed' | 'declared'
  digest: string
}

interface Requirement {
  name: CapabilityName
  accept: readonly string[]
  /** Only evidence gathered on this machine satisfies it. */
  probed: boolean
}

/** §5: what each role must have. `client_denied` alone never satisfies a role (D4). */
export const ROLE_REQUIREMENTS: Readonly<Record<ProviderRole, readonly Requirement[]>> = {
  advisor: [
    { name: 'write_boundary', accept: ['os_sandbox_readonly'], probed: true },
    { name: 'output', accept: ['structured_validated', 'text'], probed: false },
  ],
  analyst: [
    { name: 'write_boundary', accept: ['os_sandbox_readonly'], probed: true },
    { name: 'output', accept: ['structured_validated'], probed: false },
  ],
  worker: [
    { name: 'write_boundary', accept: ['workspace_write'], probed: true },
    { name: 'workspace', accept: ['cwd'], probed: false },
  ],
}

export interface RoleCheck {
  role: ProviderRole
  satisfied: boolean
  /** One line per unmet requirement, naming what is missing and what was found. */
  missing: string[]
}

export function checkRole(role: ProviderRole, capabilities: readonly CapabilityEvidenceItem[]): RoleCheck {
  const missing: string[] = []
  for (const requirement of ROLE_REQUIREMENTS[role]) {
    const found = capabilities.find(item => item.name === requirement.name)
    if (!found) missing.push(`${requirement.name}: needs ${requirement.accept.join(' or ')}, nothing recorded.`)
    else if (!requirement.accept.includes(found.value)) {
      missing.push(`${requirement.name}: needs ${requirement.accept.join(' or ')}, found ${found.value}.`)
    }
    else if (requirement.probed && found.evidence !== 'probed') {
      missing.push(`${requirement.name}: ${found.value} is only declared; it must be probed on this machine.`)
    }
  }
  return { role, satisfied: missing.length === 0, missing }
}
