#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { idSchema, MAX_PACKET_BYTES, PROVIDER_ROLES, readBounded, reconcileInputSchema } from 'contribbot-core'
import type { ProviderRole } from 'contribbot-core'
import { recoverConsultTurn } from './consult.js'
import { createConsultStore } from './composition.js'
import { launchConsultWorker } from './supervisor.js'
import { RoleUnsatisfiedError, inspectForRole } from './providers.js'
import { WorkspaceError, prepareWorkspace, startWorkspace, workspaceStatus } from './orca/workspace.js'
import { ExecUsageError, MAX_PROMPT_BYTES, executeForRole, readOutputSchema } from './provider-exec.js'

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing ${name}.`)
  return value
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      schema: { type: 'boolean' },
      profile: { type: 'string' }, role: { type: 'string' }, model: { type: 'string' }, 'data-root': { type: 'string' },
      directory: { type: 'string' }, discussion: { type: 'string' }, turn: { type: 'string' },
      request: { type: 'string' }, 'expected-revision': { type: 'string' },
      cwd: { type: 'string' }, 'output-schema': { type: 'string' }, timeout: { type: 'string' },
    },
  })
  const commands = ['provider inspect', 'provider exec', 'consult start', 'consult recover', 'consult observe', 'consult reconcile',
    'workspace prepare', 'workspace start', 'workspace status']
  const [area, action] = positionals
  const optionsFor = (allowed: string[]) => {
    for (const name of Object.keys(values)) {
      if (!allowed.includes(name)) throw new Error(`Option --${name} is not valid for this command.`)
    }
  }
  if (values.schema && positionals.length === 0) {
    optionsFor(['schema'])
    console.log(JSON.stringify({ schema_version: 1, kind: 'contribbot-runner', commands }))
  }
  else if (positionals.length !== 2 || !commands.includes(`${area} ${action}`)) {
    throw new Error('Usage: contribbot-run --schema | provider inspect [--profile <id>] [--role advisor|analyst|worker] [--model <id>] [--data-root <path>] [--output-schema <file>] (analyst needs --output-schema) | provider exec --role advisor|analyst|worker [--profile <id>] [--model <id>] [--data-root <path>] [--output-schema <file>] [--cwd <worktree>] [--timeout <seconds>] < prompt (analyst requires --output-schema, worker requires --cwd) | consult start|recover|observe|reconcile --directory <path> --discussion <id> --turn <id>. Observe requires --expected-revision; reconcile requires --request <JSON file>. | workspace prepare|start|status --request <JSON file> [--data-root <path>].')
  }
  else if (area === 'provider' && action === 'exec') {
    optionsFor(['profile', 'role', 'model', 'data-root', 'cwd', 'output-schema', 'timeout'])
    const role = required(values.role, '--role')
    if (!PROVIDER_ROLES.includes(role as ProviderRole)) throw new Error(`Unknown role ${role}. Use advisor, analyst or worker.`)
    const timeout = values.timeout === undefined ? undefined : Number(values.timeout)
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 86_400)) throw new Error('--timeout must be whole seconds between 1 and 86400.')
    let stopped = false
    const stop = () => { stopped = true }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > MAX_PROMPT_BYTES) throw new ExecUsageError(`Prompt exceeds ${MAX_PROMPT_BYTES} bytes.`)
        chunks.push(chunk)
      }
      const result = await executeForRole(Buffer.concat(chunks).toString('utf8'), {
        role: role as ProviderRole,
        ...(values.profile ? { profile: values.profile } : {}), ...(values.model ? { model: values.model } : {}),
        ...(values['data-root'] ? { dataRoot: values['data-root'] } : {}), ...(values.cwd ? { cwd: values.cwd } : {}),
        ...(values['output-schema'] ? { outputSchema: readOutputSchema(values['output-schema']) } : {}),
        ...(timeout ? { timeoutSeconds: timeout } : {}),
        aborted: () => stopped,
      })
      console.log(JSON.stringify(result))
      if (result.outcome !== 'returned') process.exitCode = 1
    }
    catch (error) {
      if (!(error instanceof ExecUsageError)) throw error
      console.log(JSON.stringify({ schema_version: 1, error: { code: 'usage', message: error.message } }))
      process.exitCode = 2
    }
  }
  else if (area === 'provider') {
    optionsFor(['profile', 'role', 'model', 'data-root', 'output-schema'])
    const role = values.role ?? 'advisor'
    if (!PROVIDER_ROLES.includes(role as ProviderRole)) throw new Error(`Unknown role ${role}. Use advisor, analyst or worker.`)
    try {
      // A schema means the caller validates replies, as exec does with the same flag (analyst needs it).
      if (values['output-schema']) readOutputSchema(values['output-schema'])
      const result = await inspectForRole(role as ProviderRole, values.profile, {
        ...(values['data-root'] ? { dataRoot: values['data-root'] } : {}), ...(values.model ? { model: values.model } : {}),
        ...(values['output-schema'] ? { output: 'structured_validated' as const } : {}),
      })
      console.log(JSON.stringify({ schema_version: 1, binding: result.binding, probe: result.probe, role_check: result.role_check }))
    }
    catch (error) {
      if (error instanceof ExecUsageError) {
        console.log(JSON.stringify({ schema_version: 1, error: { code: 'usage', message: error.message } }))
        process.exitCode = 2
      }
      else if (error instanceof RoleUnsatisfiedError) {
        console.log(JSON.stringify({ schema_version: 1, error: { code: 'role_unsatisfied', message: error.message },
          role_check: error.check, probe: error.inspection?.probe ?? null }))
        process.exitCode = 1
      }
      else throw error
    }
  }
  else if (area === 'workspace') {
    optionsFor(['request', 'data-root'])
    const payload: unknown = JSON.parse(readBounded(required(values.request, '--request'), MAX_PACKET_BYTES).toString('utf8'))
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Request must be a JSON object.')
    const run = { prepare: prepareWorkspace, start: startWorkspace, status: workspaceStatus }[action as 'prepare' | 'start' | 'status']
    try { console.log(JSON.stringify(run({ ...payload, ...(values['data-root'] ? { data_root: values['data-root'] } : {}) }))) }
    catch (error) {
      if (!(error instanceof WorkspaceError)) throw error
      console.log(JSON.stringify({ schema_version: 1, error: { code: error.code, message: error.message, ...error.details } }))
      process.exitCode = 1
    }
  }
  else {
    optionsFor(['directory', 'discussion', 'turn',
      ...(action === 'observe' ? ['expected-revision'] : []),
      ...(action === 'reconcile' ? ['request'] : [])])
    const store = createConsultStore(required(values.directory, '--directory'))
    const discussionId = idSchema.parse(required(values.discussion, '--discussion'))
    const turnId = idSchema.parse(required(values.turn, '--turn'))
    if (action === 'start') {
      if (!store.get(discussionId).turns.some(turn => turn.id === turnId)) throw new Error('Consult turn not found.')
      await launchConsultWorker(store.directory, discussionId, turnId)
      console.log(JSON.stringify({
        schema_version: 1, status: 'worker_started', discussion_id: discussionId, turn_id: turnId,
        note: 'Worker process started; claim and provider execution are reported by consult_status.',
      }))
    }
    else if (action === 'recover') {
      const turn = recoverConsultTurn(store, discussionId, turnId)
      console.log(JSON.stringify({ schema_version: 1, recovered: Boolean(turn?.output_digest), turn }))
    }
    else if (action === 'observe') {
      const revision = required(values['expected-revision'], '--expected-revision')
      if (!/^(0|[1-9]\d*)$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
        throw new Error('Expected revision must be a nonnegative safe integer.')
      }
      const observation = store.observeRelease(discussionId, turnId, Number(revision))
      console.log(JSON.stringify({ schema_version: 1, observation }))
    }
    else if (action === 'reconcile') {
      const request = reconcileInputSchema.parse(JSON.parse(readBounded(required(values.request, '--request'), MAX_PACKET_BYTES).toString('utf8')))
      const turn = store.reconcile(discussionId, turnId, request)
      console.log(JSON.stringify({ schema_version: 1, turn }))
    }
  }
}
catch (error) {
  console.log(JSON.stringify({ schema_version: 1, error: { code: 'runner_error', message: error instanceof Error ? error.message : String(error) } }))
  process.exitCode = 1
}
