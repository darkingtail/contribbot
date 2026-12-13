import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, parse } from 'node:path'
import Ajv2020 from 'ajv/dist/2020.js'
import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js'
import { inspectProfile, prepareProfileRun } from 'contribbot-agent-runtime'
import type { CapabilityEvidence, OutputHandling, RuntimeOutcome } from 'contribbot-agent-runtime'
import { checkRole } from 'contribbot-core'
import type { ProviderRole, RoleCheck } from 'contribbot-core'
import { RoleUnsatisfiedError, providerSelection } from './providers.js'

// Provider layer §8.3 (P2): one sandboxed turn for a non-TypeScript caller (Python Patrol and
// Remediate). The prompt arrives on stdin and is passed through unchanged (§8.4: the caller writes it
// and declares which parts are external data). With an output schema, the reply must be exactly one
// JSON value matching it, or the run fails; nothing is repaired, extracted from prose or retried.

export const MAX_PROMPT_BYTES = 8 * 1024 * 1024
export const MAX_SCHEMA_BYTES = 1024 * 1024
const DEFAULT_TIMEOUT_SECONDS: Record<ProviderRole, number> = { advisor: 300, analyst: 300, worker: 900 }

export type ExecOutcome = 'returned' | 'failed' | 'cancelled' | 'timed_out' | 'blocked' | 'invalid_output' | 'role_unsatisfied'

export interface ExecResult {
  schema_version: 1
  role: ProviderRole
  outcome: ExecOutcome
  /** The agent's final reply text, as returned (null when it never replied). */
  text: string | null
  /** With an output schema: the parsed, validated reply. */
  structured: unknown
  reason: string | null
  validation_errors: string[]
  binding: {
    profile: string, adapter: string, agent_version: string, model: string | null, protocol: string,
    executable_digest: string, policy_digest: string, disclosure_digest: string,
  } | null
  capabilities: CapabilityEvidence[]
  role_check: RoleCheck | null
  probe: { verified: boolean, reason: string, digest: string } | null
  workspace: string | null
  unresolved: string[]
  exit_code: number | null
}

export interface ExecOptions {
  role: ProviderRole
  profile?: string
  model?: string
  dataRoot?: string
  /** Worker only: the worktree the agent may write; it becomes the agent's working directory. */
  cwd?: string
  /** A JSON Schema the reply must satisfy. Required for analyst. */
  outputSchema?: unknown
  timeoutSeconds?: number
  /** Set by the CLI on SIGINT/SIGTERM. */
  aborted?: () => boolean
}

export class ExecUsageError extends Error {}

/** Compile a caller's JSON Schema (draft 2020-12, the dialect Pydantic emits). */
export function compileOutputSchema(schema: unknown): ValidateFunction {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new ExecUsageError('Output schema must be a JSON object.')
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false })
  try { return ajv.compile(schema as object) }
  catch (error) { throw new ExecUsageError(`Output schema is not a valid JSON Schema: ${error instanceof Error ? error.message : String(error)}`) }
}

export function readOutputSchema(path: string): unknown {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > MAX_SCHEMA_BYTES) throw new ExecUsageError(`Output schema ${path} must be a regular file of at most ${MAX_SCHEMA_BYTES} bytes.`)
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) { throw new ExecUsageError(`Output schema ${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`) }
}

/**
 * The reply must be one JSON value: either the whole text, or the whole text wrapped in a single
 * ```json fence (agents commonly add one). Prose around it fails; nothing is searched for.
 */
export function parseStructuredReply(text: string): { ok: true, value: unknown } | { ok: false, reason: string } {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed)
  const body = fenced ? fenced[1]! : trimmed
  try { return { ok: true, value: JSON.parse(body) } }
  catch { return { ok: false, reason: 'The reply is not a single JSON value (prose or more than one fenced block around it is not accepted).' } }
}

const describeErrors = (errors: ErrorObject[] | null | undefined) =>
  (errors ?? []).slice(0, 20).map(error => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}${error.params && Object.keys(error.params).length ? ` ${JSON.stringify(error.params)}` : ''}`)

/** A worker's directory: absolute, existing, real (no symlink), and neither `/` nor the home directory. */
export function workerDirectory(cwd: string): string {
  if (!isAbsolute(cwd)) throw new ExecUsageError('--cwd must be an absolute path.')
  const stat = lstatSync(cwd)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ExecUsageError('--cwd must be a real directory, not a link.')
  const real = realpathSync(cwd)
  if (real === parse(real).root || real === realpathSync(homedir())) throw new ExecUsageError('--cwd must be a worktree, not the filesystem root or the home directory.')
  return real
}

function empty(role: ProviderRole, outcome: ExecOutcome, reason: string | null): ExecResult {
  return {
    schema_version: 1, role, outcome, text: null, structured: null, reason, validation_errors: [], binding: null,
    capabilities: [], role_check: null, probe: null, workspace: null, unresolved: [], exit_code: null,
  }
}

/**
 * Inspect the role's profile (probe the sandbox, fingerprint the agent), refuse if it does not qualify,
 * then run exactly one turn and judge the reply. No other agent is ever tried.
 */
export async function executeForRole(prompt: string, options: ExecOptions): Promise<ExecResult> {
  const { role } = options
  if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new ExecUsageError(`Prompt exceeds ${MAX_PROMPT_BYTES} bytes.`)
  if (!prompt.trim()) throw new ExecUsageError('Prompt on stdin is empty.')
  if (role === 'analyst' && options.outputSchema === undefined) throw new ExecUsageError('The analyst role requires --output-schema.')
  if (role === 'worker' && !options.cwd) throw new ExecUsageError('The worker role requires --cwd <worktree>.')
  if (role !== 'worker' && options.cwd) throw new ExecUsageError('--cwd is only for the worker role.')
  const validate = options.outputSchema === undefined ? null : compileOutputSchema(options.outputSchema)
  const workspace = options.cwd ? workerDirectory(options.cwd) : undefined
  const output: OutputHandling = validate ? 'structured_validated' : 'text'

  const selection = providerSelection(role, options.profile, {
    ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}), ...(workspace ? { workspace } : {}),
  })
  const inspection = await inspectProfile(selection.spec, selection.context, options.model, { output })
  const { binding } = inspection
  const check = checkRole(role, binding.capabilities)
  const base: ExecResult = {
    ...empty(role, 'blocked', null),
    binding: {
      profile: binding.profile, adapter: binding.adapter, agent_version: binding.agent_version, model: binding.model,
      protocol: binding.protocol, executable_digest: binding.executable_digest,
      policy_digest: binding.sandbox.policy_digest, disclosure_digest: binding.disclosure_digest,
    },
    capabilities: binding.capabilities, role_check: check,
    probe: { verified: inspection.probe.verified, reason: inspection.probe.reason, digest: inspection.probe.digest },
    workspace: workspace ?? null,
  }
  if (!check.satisfied) {
    return { ...base, outcome: 'role_unsatisfied', reason: new RoleUnsatisfiedError(binding.profile, check, inspection).message }
  }

  const prepared = await prepareProfileRun(binding, selection.spec, selection.context)
  try {
    if (prepared.status === 'blocked') return { ...base, outcome: 'blocked', reason: prepared.reason }
    const deadline = Date.now() + (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS[role]) * 1000
    let timedOut = false
    const outcome: RuntimeOutcome = await prepared.run(prompt, {
      onProcess: () => {},
      shouldTerminate: () => {
        if (Date.now() > deadline) timedOut = true
        return timedOut || (options.aborted?.() ?? false)
      },
    })
    const result: ExecResult = { ...base, text: outcome.text, unresolved: outcome.unresolved, exit_code: outcome.exit_code, reason: outcome.reason }
    if (outcome.outcome === 'cancelled') return { ...result, outcome: timedOut ? 'timed_out' : 'cancelled', reason: timedOut ? 'The turn exceeded its timeout and was cancelled.' : outcome.reason }
    if (outcome.outcome === 'failed' || outcome.text === null) return { ...result, outcome: 'failed', reason: outcome.reason ?? 'The agent returned no reply.' }
    if (!validate) return { ...result, outcome: 'returned' }
    const parsed = parseStructuredReply(outcome.text)
    if (!parsed.ok) return { ...result, outcome: 'invalid_output', reason: parsed.reason }
    if (!validate(parsed.value)) {
      return { ...result, outcome: 'invalid_output', reason: 'The reply does not match the output schema.', validation_errors: describeErrors(validate.errors) }
    }
    return { ...result, outcome: 'returned', structured: parsed.value }
  }
  finally { for (const item of prepared.preparations) item.cleanup?.() }
}
