import { spawnSync } from 'node:child_process'
import { z } from 'zod'

// Thin adapter over the `orca` CLI. Only the fields used here are parsed; anything else in a
// reply is ignored, so Orca can add fields. Orca types stay in this folder.

const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string().default('') }).optional(),
  _meta: z.object({ runtimeId: z.string().nullable().optional() }).optional(),
})
const worktreeSchema = z.object({ path: z.string().min(1), branch: z.string().default(''), comment: z.string().nullish() })
const agentSchema = z.object({ agent: z.string().nullish(), state: z.string().nullish() })

export type OrcaWorktree = z.infer<typeof worktreeSchema>
export type OrcaAgent = z.infer<typeof agentSchema>

/** `lost`: the request may have taken effect, but no usable reply arrived. */
export type OrcaReply<T> =
  | { kind: 'ok', value: T, runtimeId: string | null }
  | { kind: 'refused', code: string, message: string }
  | { kind: 'lost', reason: string }

const QUERY_TIMEOUT_MS = 30_000
const EFFECT_TIMEOUT_MS = 300_000

export class OrcaClient {
  private readonly env: NodeJS.ProcessEnv
  private readonly effectTimeoutMs: number

  constructor(options: { env?: NodeJS.ProcessEnv, effectTimeoutMs?: number } = {}) {
    // The worktree must be on this machine: never follow a paired remote Orca, or an inherited Git context.
    this.env = Object.fromEntries(Object.entries(options.env ?? process.env)
      .filter(([key]) => !/^GIT_/i.test(key) && key !== 'ORCA_ENVIRONMENT' && key !== 'ORCA_PAIRING_CODE'))
    this.effectTimeoutMs = options.effectTimeoutMs ?? EFFECT_TIMEOUT_MS
  }

  private call<T>(args: string[], schema: z.ZodType<T, z.ZodTypeDef, unknown>, timeout = QUERY_TIMEOUT_MS): OrcaReply<T> {
    const result = spawnSync('orca', [...args, '--json'], {
      env: this.env, encoding: 'utf8', windowsHide: true, shell: false, timeout,
      maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    })
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { kind: 'refused', code: 'orca_not_installed', message: 'The orca command was not found on PATH.' }
    }
    let raw: unknown
    try { raw = JSON.parse(result.stdout) }
    catch {
      return { kind: 'lost', reason: result.error?.message ?? `No JSON reply (exit ${result.status ?? result.signal}).` }
    }
    const envelope = envelopeSchema.safeParse(raw)
    if (!envelope.success) return { kind: 'lost', reason: 'Unrecognized reply envelope.' }
    if (!envelope.data.ok) {
      const error = envelope.data.error
      return error ? { kind: 'refused', code: error.code, message: error.message } : { kind: 'lost', reason: 'Failure without an error code.' }
    }
    const value = schema.safeParse(envelope.data.result)
    if (!value.success) return { kind: 'lost', reason: 'Reply is missing expected fields.' }
    return { kind: 'ok', value: value.data, runtimeId: envelope.data._meta?.runtimeId ?? null }
  }

  status() {
    return this.call(['status'], z.object({ runtime: z.object({ reachable: z.boolean(), runtimeId: z.string().nullish() }) }))
  }

  repositories() {
    return this.call(['repo', 'list'], z.object({ repos: z.array(z.object({ path: z.string() })) }))
  }

  installedAgents() {
    return this.call(['agent', 'installed'], z.object({ agents: z.array(z.object({ id: z.string() })) }))
  }

  worktrees(repository: string) {
    // A missing `truncated` is not proof of a complete list.
    return this.call(['worktree', 'list', '--repo', `path:${repository}`, '--limit', '1000'],
      z.object({ worktrees: z.array(worktreeSchema), truncated: z.boolean().default(true) }))
  }

  createWorktree(input: { repository: string, name: string, base: string, comment: string }) {
    return this.call(['worktree', 'create', '--repo', `path:${input.repository}`, '--name', input.name,
      '--base-branch', input.base, '--no-parent', '--setup', 'skip', '--comment', input.comment],
    z.object({ worktree: worktreeSchema }), this.effectTimeoutMs)
  }

  agents(worktree: string) {
    return this.call(['agent', 'list', '--worktree', `path:${worktree}`],
      z.object({ agents: z.array(agentSchema), truncated: z.boolean().default(true) }))
  }

  /** Replaying the same operation id with the same arguments returns the original launch. */
  launchAgent(input: { worktree: string, agent: string, prompt: string, operationId: string }) {
    return this.call(['agent', 'launch', '--worktree', `path:${input.worktree}`, '--agent', input.agent,
      '--surface', 'terminal', '--prompt', input.prompt, '--retry-launch', input.operationId],
    z.object({}).passthrough(), this.effectTimeoutMs)
  }
}
