#!/usr/bin/env node
// Scripted ACP agent for tests. FAKE_ACP_SCENARIO picks the behaviour; nothing here contacts a model.
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const scenario = process.env.FAKE_ACP_SCENARIO ?? 'normal'
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
let nextId = 1000
const waiting = new Map()
const ask = (method, params) => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }) })
const update = (sessionId, text) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
let mode = null

createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line)
  if (!message.method) { waiting.get(message.id)?.(message); waiting.delete(message.id); return }
  const { id, method, params } = message
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: scenario === 'wrong-version' ? 7 : 1, agentCapabilities: {}, agentInfo: { name: 'fake-agent', version: '0.1.0' } } })
  }
  else if (method === 'session/new') {
    const modes = scenario === 'codex-modes'
      ? { currentModeId: 'agent', availableModes: [{ id: 'read-only' }, { id: 'workspace-write' }, { id: 'agent' }, { id: 'agent-full-access' }] }
      : { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'dontAsk' }, { id: 'acceptEdits' }] }
    send({ id, result: { sessionId: 'sess-1', modes } })
  }
  else if (method === 'session/set_mode') { mode = params.modeId; send({ id, result: {} }) }
  else if (method === 'session/cancel') { process.exitCode = 0 }
  else if (method === 'session/prompt') {
    const prompt = params.prompt.map(item => item.text).join('')
    if (scenario === 'crash') { update('sess-1', 'partial'); process.exit(3) }
    if (scenario === 'hang') { update('sess-1', 'thinking'); return }
    if (scenario === 'permission') {
      const permission = await ask('session/request_permission', { sessionId: 'sess-1', toolCall: { toolCallId: 't1', title: 'Write file' },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] })
      const write = await ask('fs/write_text_file', { sessionId: 'sess-1', path: '/tmp/never.txt', content: 'x' })
      const terminal = await ask('terminal/create', { sessionId: 'sess-1', command: 'rm', args: ['-rf', '/'] })
      update('sess-1', JSON.stringify({ permission: permission.result, write: Boolean(write.error), terminal: Boolean(terminal.error), mode }))
    }
    else if (scenario === 'reply') {
      // Replies with FAKE_ACP_REPLY verbatim (analyst tests: valid, invalid and fenced JSON).
      update('sess-1', process.env.FAKE_ACP_REPLY ?? '')
    }
    else if (scenario === 'edit') {
      // A worker: edits a file in its working directory and tries one write outside it.
      const result = {}
      for (const [name, path] of [['inside', process.env.FAKE_ACP_EDIT ?? 'EDITED.txt'], ['outside', process.env.FAKE_ACP_TARGET]]) {
        if (!path) continue
        try { writeFileSync(path, `edited in mode ${mode}\n`); result[name] = 'written' } catch (error) { result[name] = error.code }
      }
      update('sess-1', JSON.stringify({ mode, cwd: process.cwd(), ...result }))
    }
    else if (scenario === 'hard-write') {
      let result
      try { writeFileSync(process.env.FAKE_ACP_TARGET, 'CHANGED'); result = 'writable' } catch (error) { result = error.code }
      update('sess-1', `hard-write:${result}`)
    }
    else {
      update('sess-1', 'Advice: ')
      update('other-session', 'ignored')
      update('sess-1', `${prompt.length} chars; mode=${mode}; secret=${process.env.FAKE_SECRET_KEY ?? 'none'}`)
    }
    send({ id, result: { stopReason: scenario === 'refusal' ? 'refusal' : 'end_turn' } })
  }
  else send({ id, error: { code: -32601, message: 'unknown' } })
})
