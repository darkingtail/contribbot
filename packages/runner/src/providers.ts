import { inspectProfile, prepareProfileRun, verifyProfileBinding } from 'contribbot-agent-runtime'
import type { OutputHandling, ProfileContext, ProfileInspection, ProfileSpec, ProviderBindingDescriptor } from 'contribbot-agent-runtime'
import { DEFAULT_DENY_READ, checkRole, readProvidersConfig, selectProfile } from 'contribbot-core'
import { projectDataRoot } from 'contribbot-core/repository/ref'
import type { ProviderRole, ProvidersConfig, RoleCheck } from 'contribbot-core'

// Provider layer §8.2: Runner assembles. It reads providers.yaml through Core, turns the chosen profile
// into the runtime's plain specification, and applies Core's role table to the runtime's evidence.

export interface ProviderSelection {
  config: ProvidersConfig
  spec: ProfileSpec
  context: ProfileContext
}

export function providerSelection(role: ProviderRole, profileId: string | undefined, options: { dataRoot?: string, workspace?: string } = {}): ProviderSelection {
  const dataRoot = projectDataRoot(options.dataRoot)
  const config = readProvidersConfig(dataRoot)
  const { id, profile } = selectProfile(config, role, profileId)
  return {
    config,
    spec: {
      id, adapter: profile.adapter, executable: profile.executable, args: profile.args, env: profile.env,
      writable_state: profile.writable_state, network_allow: profile.network_allow, node_env_proxy: profile.node_env_proxy,
      ...(profile.state_env ? { state_env: profile.state_env } : {}),
      ...(profile.model ? { model: profile.model } : {}),
      ...(profile.worker_mode ? { worker_mode: profile.worker_mode } : {}),
    },
    context: {
      sandbox: {
        engine: config.sandbox.engine, executable: config.sandbox.executable, network_allow: config.sandbox.network_allow,
        deny_read: [...new Set([...DEFAULT_DENY_READ, ...config.sandbox.deny_read])],
        ...(config.sandbox.allow_local_ports ? { allow_local_ports: true } : {}),
      },
      data_root: dataRoot, role,
      ...(options.workspace ? { workspace: options.workspace } : {}),
    },
  }
}

export class RoleUnsatisfiedError extends Error {
  readonly check: RoleCheck
  readonly inspection: ProfileInspection | null

  constructor(profile: string, check: RoleCheck, inspection: ProfileInspection | null) {
    super(`Profile ${profile} cannot serve as ${check.role}: ${check.missing.join(' ')} No other agent is chosen automatically.`)
    this.check = check
    this.inspection = inspection
  }
}

/** Inspect a profile for a role and refuse, with the missing evidence named, when it does not qualify. */
/**
 * `output` says how the caller will treat replies: `structured_validated` only when it checks them
 * against a schema (as `provider exec --output-schema` and Patrol do), which the analyst role needs.
 */
export async function inspectForRole(role: ProviderRole, profileId: string | undefined, options: { dataRoot?: string, model?: string, output?: OutputHandling } = {}) {
  const selection = providerSelection(role, profileId, options)
  const inspection = await inspectProfile(selection.spec, selection.context, options.model, options.output ? { output: options.output } : undefined)
  const check = checkRole(role, inspection.binding.capabilities)
  if (!check.satisfied) throw new RoleUnsatisfiedError(selection.spec.id, check, inspection)
  return { ...inspection, role_check: check }
}

/** The authorized binding must still describe the configured profile, and still qualify for the role. */
export async function verifyForRole(binding: ProviderBindingDescriptor, role: ProviderRole, options: { dataRoot?: string } = {}) {
  const check = checkRole(role, binding.capabilities)
  if (!check.satisfied) throw new RoleUnsatisfiedError(binding.profile, check, null)
  const selection = providerSelection(role, binding.profile, options)
  await verifyProfileBinding(binding, selection.spec, selection.context)
  return selection
}

export async function prepareForRole(binding: ProviderBindingDescriptor, role: ProviderRole, options: { dataRoot?: string } = {}) {
  const selection = await verifyForRole(binding, role, options)
  return prepareProfileRun(binding, selection.spec, selection.context)
}
