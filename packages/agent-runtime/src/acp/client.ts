import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { describeProcessAsync } from '../process.js'
import { MAX_OUTPUT_BYTES, redactOutput } from '../transport.js'
import type { LaunchPlan, RuntimeOutcome, TurnControl } from '../transport.js'

// Agent Client Protocol over stdio (provider layer design §3, §7): newline-delimited JSON-RPC 2.0.
// Only the core subset is used: initialize, session/new, session/set_mode, session/prompt, session/cancel.
// The client declares no file system or terminal capability and refuses every permission request,
// so an agent that asks is told no. That is the second safeguard; the OS sandbox is the first (D4).

export const ACP_PROTOCOL_VERSION = 1

export interface AcpTurnOptions {
  /** Session modes to try, in order, before prompting (for example a "never ask, never act" mode). */
  preferred_modes?: readonly string[]
  /** Upper bound for initialize and session/new, which never involve the model. */
  setup_timeout_ms?: number
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number, message: string }
}

const REFUSED_METHODS = /^(?:fs\/|terminal\/)/

/** Pick the option that refuses; when none is offered, cancel the request. */
export function refusePermission(params: Record<string, unknown> | undefined) {
  const options = Array.isArray(params?.options) ? params.options as Array<{ optionId?: unknown, kind?: unknown }> : []
  const reject = options.find(option => option.kind === 'reject_once') ?? options.find(option => option.kind === 'reject_always')
  return typeof reject?.optionId === 'string'
    ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}

class AcpConnection {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void, reject: (error: Error) => void }>()
  private buffer = ''
  private readonly decoder = new StringDecoder('utf8')
  readonly chunks: string[] = []
  readonly refused: string[] = []
  transcript = ''
  transcriptBytes = 0
  truncated = false
  protocolError: string | null = null

  private readonly child: ChildProcessWithoutNullStreams
  private readonly sessionFilter: () => string | null

  constructor(child: ChildProcessWithoutNullStreams, sessionFilter: () => string | null) {
    this.child = child
    this.sessionFilter = sessionFilter
    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
  }

  private record(line: string) {
    const bytes = Buffer.byteLength(line) + 1
    if (this.transcriptBytes + bytes > MAX_OUTPUT_BYTES) { this.truncated = true; return }
    this.transcriptBytes += bytes
    this.transcript += `${line}\n`
  }

  private receive(chunk: Buffer) {
    this.buffer += this.decoder.write(chunk)
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.handle(line)
    }
    if (this.buffer.length > MAX_OUTPUT_BYTES) {
      this.truncated = true
      this.fail('Agent sent an unterminated message over the size limit.')
    }
  }

  private handle(line: string) {
    this.record(line)
    let message: JsonRpcMessage
    try { message = JSON.parse(line) as JsonRpcMessage }
    catch { this.fail('Agent wrote a line that is not JSON-RPC.'); return }
    if (!message || typeof message !== 'object') { this.fail('Agent wrote a non-object message.'); return }
    if (message.method && message.id !== undefined && message.id !== null) this.answer(message)
    else if (message.method) this.notification(message)
    else if (typeof message.id === 'number' && this.pending.has(message.id)) {
      const waiter = this.pending.get(message.id)!
      this.pending.delete(message.id)
      if (message.error) waiter.reject(new Error(`${message.error.message} (${message.error.code})`))
      else waiter.resolve(message.result)
    }
  }

  private answer(message: JsonRpcMessage) {
    const method = message.method!
    if (method === 'session/request_permission') {
      this.refused.push(method)
      this.send({ jsonrpc: '2.0', id: message.id, result: refusePermission(message.params) })
    }
    else {
      if (REFUSED_METHODS.test(method)) this.refused.push(method)
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `${method} is not available to this agent.` } })
    }
  }

  private notification(message: JsonRpcMessage) {
    if (message.method !== 'session/update') return
    const params = message.params ?? {}
    const session = this.sessionFilter()
    if (session && params.sessionId !== session) return
    const update = params.update as { sessionUpdate?: unknown, content?: { type?: unknown, text?: unknown } } | undefined
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
      this.chunks.push(update.content.text)
    }
  }

  send(message: JsonRpcMessage) {
    if (this.child.stdin.destroyed || !this.child.stdin.writable) return
    const line = JSON.stringify(message)
    this.record(line)
    this.child.stdin.write(`${line}\n`)
  }

  request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const settle = (fn: () => void) => { if (timer) clearTimeout(timer); fn() }
      this.pending.set(id, { resolve: value => settle(() => resolve(value)), reject: error => settle(() => reject(error)) })
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          reject(new Error(`${method} did not answer within ${timeoutMs} ms.`))
        }, timeoutMs)
      }
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: Record<string, unknown>) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  fail(reason: string) {
    this.protocolError ??= reason
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id)
      waiter.reject(new Error(reason))
    }
  }
}

const clientInitialize = {
  protocolVersion: ACP_PROTOCOL_VERSION,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
}

function startProcess(plan: LaunchPlan, control?: TurnControl): ChildProcessWithoutNullStreams {
  const start = () => spawn(plan.executable, plan.argv, {
    cwd: plan.cwd, env: plan.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  return control?.dispatch ? control.dispatch(start) : start()
}

export interface AcpAgentInfo {
  protocol_version: number
  agent_name: string | null
  agent_version: string | null
}

/** Start the agent, run initialize only, and stop it. No session is created and no model is contacted. */
export async function acpInitialize(plan: LaunchPlan, timeoutMs = 20_000): Promise<AcpAgentInfo> {
  const child = startProcess(plan)
  const connection = new AcpConnection(child, () => null)
  child.stdin.on('error', () => connection.fail('Agent closed its input.'))
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString('utf8') })
  const exited = new Promise<never>((_, reject) => {
    child.once('error', error => reject(new Error(`Agent could not start: ${error.message}`)))
    child.once('close', code => reject(new Error(`Agent exited (${code}) before answering initialize. ${redactOutput(stderr, plan.env).trim()}`.trim())))
  })
  try {
    const result = await Promise.race([connection.request('initialize', clientInitialize, timeoutMs), exited]) as {
      protocolVersion?: unknown, agentInfo?: { name?: unknown, version?: unknown },
    }
    if (result?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(`Agent speaks ACP protocol ${String(result?.protocolVersion)}, not ${ACP_PROTOCOL_VERSION}.`)
    }
    return {
      protocol_version: ACP_PROTOCOL_VERSION,
      agent_name: typeof result.agentInfo?.name === 'string' ? result.agentInfo.name : null,
      agent_version: typeof result.agentInfo?.version === 'string' ? result.agentInfo.version : null,
    }
  }
  finally {
    exited.catch(() => undefined)
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

/** Run one prompt turn in a fresh session and normalize it into the shared runtime outcome. */
export function runAcpTurn(plan: LaunchPlan, prompt: string, options: AcpTurnOptions, control: TurnControl): Promise<RuntimeOutcome> {
  return new Promise(resolve => {
    let sessionId: string | null = null
    let stderr = ''
    let stderrBytes = 0
    let spawned = false, terminated = false, tracking = true, finished = false
    let answer: { stopReason: string | null, error: string | null } | null = null
    const child = startProcess(plan, control)
    const connection = new AcpConnection(child, () => sessionId)
    const errDecoder = new StringDecoder('utf8')
    child.stderr.on('data', (chunk: Buffer) => {
      const remaining = Math.max(0, MAX_OUTPUT_BYTES - stderrBytes)
      stderrBytes += Math.min(remaining, chunk.length)
      if (remaining < chunk.length) connection.truncated = true
      stderr += errDecoder.write(chunk.subarray(0, remaining))
    })
    child.on('error', () => { tracking = false; connection.fail('Agent process failed to start or crashed.') })
    child.stdin.on('error', () => connection.fail('Agent closed its input.'))
    let handlePromise: Promise<void> = Promise.resolve()

    const timer = setInterval(() => {
      try {
        if (terminated || !control.shouldTerminate()) return
        terminated = true
        if (sessionId) connection.notify('session/cancel', { sessionId })
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill() }, 2_000).unref()
      }
      catch { tracking = false }
    }, 250)

    const conversation = async () => {
      const setup = options.setup_timeout_ms ?? 30_000
      const initialized = await connection.request('initialize', clientInitialize, setup) as { protocolVersion?: unknown }
      if (initialized?.protocolVersion !== ACP_PROTOCOL_VERSION) throw new Error(`Agent speaks ACP protocol ${String(initialized?.protocolVersion)}.`)
      const session = await connection.request('session/new', { cwd: plan.cwd, mcpServers: [] }, setup) as {
        sessionId?: unknown, modes?: { availableModes?: Array<{ id?: unknown }> },
      }
      if (typeof session?.sessionId !== 'string') throw new Error('Agent returned no session id.')
      sessionId = session.sessionId
      const available = (session.modes?.availableModes ?? []).map(mode => mode.id).filter((id): id is string => typeof id === 'string')
      const preferred = options.preferred_modes ?? []
      const mode = preferred.find(item => available.includes(item))
      if (preferred.length && !mode) {
        // The agent's own default is unknown and often permissive (Claude "auto", Codex "agent"), so never fall back to it.
        throw new Error(`Agent offers session modes [${available.join(', ') || 'none'}]; none of [${preferred.join(', ')}] fits this role. No prompt was sent.`)
      }
      if (mode) await connection.request('session/set_mode', { sessionId, modeId: mode }, setup)
      if (terminated) return { stopReason: 'cancelled', error: null }
      const result = await connection.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }) as { stopReason?: unknown }
      return { stopReason: typeof result?.stopReason === 'string' ? result.stopReason : null, error: null }
    }

    child.once('spawn', () => {
      spawned = true
      const spawnedAt = Date.now()
      handlePromise = describeProcessAsync(child.pid!).then(handle => {
        if (child.exitCode !== null || child.signalCode !== null || (handle.started_at && handle.started_at > spawnedAt + 1000)) handle.started_at = null
        control.onProcess(handle)
      }).catch(() => { tracking = false })
      conversation().then(value => { answer = value }, (error: Error) => { answer = { stopReason: null, error: error.message } })
        .finally(() => {
          finished = true
          child.stdin.end()
          setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill() }, 5_000).unref()
        })
    })

    child.once('close', async (code, signal) => {
      clearInterval(timer)
      connection.fail('Agent process exited.')
      await handlePromise
      // Let a resolved conversation promise publish its answer before deciding.
      await new Promise(next => setImmediate(next))
      const stdout = redactOutput(connection.transcript, plan.env)
      stderr = redactOutput(stderr + errDecoder.end(), plan.env)
      const outcome = answer as { stopReason: string | null, error: string | null } | null
      const completed = finished && outcome?.stopReason !== null && outcome?.stopReason !== undefined
      const base = {
        stdout, stderr, exit_code: code, signal,
        integrity: connection.truncated ? 'truncated' as const : 'ok' as const,
        unresolved: spawned && (terminated || !tracking || !completed)
          ? ['Descendant liveness and remote consumption are not established after abnormal process exit or lost tracking.'] : [],
      }
      const text = connection.chunks.join('')
      if (terminated) resolve({ ...base, text: null, outcome: 'cancelled', reason: 'User requested advisor termination.' })
      else if (connection.truncated) resolve({ ...base, text: null, outcome: 'failed', reason: 'Advisor output byte limit exceeded.' })
      else if (!tracking) resolve({ ...base, text: null, outcome: 'failed', reason: 'Advisor process or receipt tracking failed.' })
      else if (!outcome || outcome.error) {
        resolve({ ...base, text: null, outcome: 'failed', reason: `ACP turn failed: ${outcome?.error ?? connection.protocolError ?? 'no answer'}` })
      }
      else if (outcome.stopReason === 'end_turn' && text.trim()) resolve({ ...base, text, outcome: 'returned', reason: null })
      else if (outcome.stopReason === 'cancelled') resolve({ ...base, text: null, outcome: 'cancelled', reason: 'Agent reported the turn cancelled.' })
      else resolve({ ...base, text: null, outcome: 'failed', reason: `Agent stopped with ${outcome.stopReason ?? 'no stop reason'} and ${text.trim() ? 'partial' : 'no'} text.` })
    })
  })
}

export function refusedRequests(outcome: RuntimeOutcome): string[] {
  return outcome.stdout.split('\n').filter(Boolean).flatMap(line => {
    try {
      const message = JSON.parse(line) as JsonRpcMessage
      return message.method && message.id !== undefined && (message.method === 'session/request_permission' || REFUSED_METHODS.test(message.method))
        ? [message.method] : []
    }
    catch { return [] }
  })
}
