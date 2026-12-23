import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Orca panels have no network, not even to 127.0.0.1 (docs/plans/2026-12-22-orca-panel-spike.md).
// This worker reads the local app API for them. The token stays in this process: it is read from
// server.json per request and never returned, posted, logged or put in a URL.

const API = '/api/v1/'
// Orca refuses plugin.request answers over 1 MiB; leave room for the envelope.
const MAX_ANSWER_BYTES = 1_000_000
const RETRY_MS = 3000

class Unavailable extends Error {}

export function readServer(dataRoot) {
  let record
  try { record = JSON.parse(readFileSync(join(dataRoot, 'app', 'server.json'), 'utf8')) }
  catch { throw new Unavailable('The contribbot app server is not running. Start it with: pnpm app') }
  const { pid, port, token } = record ?? {}
  if (!Number.isInteger(pid) || !Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string') {
    throw new Unavailable('The app server record is not valid. Restart the app server.')
  }
  // A record left by a killed server must not send its token to whatever took the port since.
  try { process.kill(pid, 0) }
  catch { throw new Unavailable('The contribbot app server has stopped. Start it with: pnpm app') }
  return { origin: `http://127.0.0.1:${port}`, token }
}

function failure(status, code, message) {
  return { status, body: JSON.stringify({ error: { code, message } }) }
}

/** One read. `path` comes from the panel, so it may only name a GET under /api/v1/ of this server. */
export async function read(dataRoot, path, signal) {
  let server
  try { server = readServer(dataRoot) }
  catch (error) { return failure(503, 'app_server_unavailable', error.message) }
  let url
  try { url = new URL(typeof path === 'string' ? path : '', server.origin) }
  catch { url = null }
  if (!url || url.origin !== server.origin || !url.pathname.startsWith(API) || url.pathname === `${API}events`) {
    return failure(400, 'invalid_path', 'Only /api/v1/ reads are allowed.')
  }
  let status, body
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json', authorization: `Bearer ${server.token}` }, redirect: 'error', signal,
    })
    status = response.status
    body = await response.text()
  }
  catch { return failure(503, 'app_server_unavailable', 'The contribbot app server did not answer.') }
  const answer = { status, body }
  if (Buffer.byteLength(JSON.stringify(answer)) > MAX_ANSWER_BYTES) {
    return failure(502, 'answer_too_large', 'This view is too large for an Orca panel. Open it in the browser.')
  }
  return answer
}

/** Follows the server's change events for as long as `signal` allows, reconnecting when it drops. */
export async function follow(dataRoot, { signal, onChange, onState }) {
  while (!signal.aborted) {
    try {
      const server = readServer(dataRoot)
      const response = await fetch(`${server.origin}${API}events`, {
        headers: { authorization: `Bearer ${server.token}` }, redirect: 'error', signal,
      })
      if (!response.ok) throw new Unavailable('No event stream.')
      onState(true)
      let buffer = ''
      const decoder = new TextDecoder()
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true })
        const blocks = buffer.split('\n\n')
        buffer = blocks.pop()
        for (const block of blocks) {
          const data = block.split('\n').find(line => line.startsWith('data: '))
          if (block.startsWith('event: project_changed') && data) onChange(data.slice(6))
        }
      }
    }
    catch { /* Not running or dropped: the state below says so, then try again. */ }
    if (signal.aborted) return
    onState(false)
    await new Promise(resolve => setTimeout(resolve, RETRY_MS))
  }
}

function configuredDataRoot() {
  // Written only by `build --data-root` (tests and trials); holds a path, never a credential.
  try { return JSON.parse(readFileSync(new URL('./data-root.json', import.meta.url), 'utf8')).dataRoot }
  catch (error) {
    if (error.code === 'ENOENT') return join(homedir(), '.contribbot')
    throw error
  }
}

let following = null

export default function activate(orca) {
  const dataRoot = configuredDataRoot()
  let connected = false
  orca.panels.handle('api.read', (input, context) => read(dataRoot, input?.path, context.signal))
  // Panels repeat this, so a worker Orca stopped starts following again.
  orca.panels.handle('events.follow', () => {
    if (!following) {
      following = new AbortController()
      void follow(dataRoot, {
        signal: following.signal,
        onChange: data => orca.panels.post('project_changed', { data }),
        onState: (value) => {
          if (value === connected) return
          connected = value
          orca.panels.post('events.state', { connected })
        },
      })
    }
    return { connected }
  })
}

export function deactivate() {
  following?.abort()
  following = null
}
