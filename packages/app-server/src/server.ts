import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { CONFIG_SCHEMA_VERSION } from 'contribbot-core/repository/config'
import { projectDataRoot } from 'contribbot-core/repository/ref'
import { Credentials, hostAllowed, originAllowed } from './auth.js'
import { ChangeWatcher, type ProjectChanged } from './events.js'
import {
  ApiError, getAttention, getKnowledge, getKnowledgeEntry, getPatrolLatest, getProject, getTodo, getUpstream,
  listProjects, listTodos, parseProjectStatus, parseTodoStatus, type Result,
} from './read-model.js'
import { assertNoRunningServer, removeServerRecord, writeServerRecord } from './state.js'
import { knowledgeWrite, todoWrite, upstreamWrite } from './writes.js'

export const DEFAULT_PORT = 4173

export interface AppServerOptions {
  /** Data root; defaults to `~/.contribbot`. */
  root?: string
  /** 0 picks a free port (tests). */
  port?: number
  /** Watcher timings, for tests. */
  debounceMs?: number
  heartbeatMs?: number
}

export interface RunningAppServer {
  port: number
  url: string
  /** One-time URL that signs a browser in with a session cookie. */
  loginUrl: string
  token: string
  close(): Promise<void>
}

const VERSION = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
  }
  catch { return 'unknown' }
})()

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

const PUBLIC_DIRECTORY = new URL('../public/', import.meta.url)
const ASSETS: Record<string, string> = {
  '/index.html': 'text/html; charset=utf-8',
  '/app.js': 'text/javascript; charset=utf-8',
  '/view.js': 'text/javascript; charset=utf-8',
  '/styles.css': 'text/css; charset=utf-8',
}
// Same-origin only: no inline script or style, no third-party loads, and not framable until an
// Orca panel (design S6) actually needs it.
const FRONTEND_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', ...headers })
  response.end(`${JSON.stringify(body)}\n`)
}

function fail(response: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  send(response, status, { error: { code, message } }, headers)
}

function ok<T>(response: ServerResponse, result: Result<T>): void {
  send(response, 200, { data: result.data, problems: result.problems, generated_at: new Date().toISOString() })
}

const MAX_BODY_BYTES = 256 * 1024

/** Reads a JSON body. Requiring application/json also keeps plain HTML forms from posting here. */
function readJson(request: IncomingMessage): Promise<unknown> {
  const type = (request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
  if (type !== 'application/json') {
    return Promise.reject(new ApiError(415, 'unsupported_media_type', 'Writes take Content-Type: application/json.'))
  }
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    // An oversized body is drained, not kept, so the client still gets the 413 reply.
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY_BYTES) chunks.push(chunk)
    })
    request.on('error', reject)
    request.on('end', () => {
      if (size > MAX_BODY_BYTES) return reject(new ApiError(413, 'body_too_large', `Request bodies are limited to ${MAX_BODY_BYTES} bytes.`))
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text.trim()) return resolvePromise(undefined)
      try { resolvePromise(JSON.parse(text)) }
      catch { reject(new ApiError(400, 'invalid_json', 'The request body is not valid JSON.')) }
    })
  })
}

function segments(pathname: string): string[] {
  try { return pathname.split('/').filter(Boolean).map(decodeURIComponent) }
  catch { throw new ApiError(400, 'invalid_path', 'The request path is not valid percent-encoding.') }
}

export async function startAppServer(options: AppServerOptions = {}): Promise<RunningAppServer> {
  const { root } = options
  assertNoRunningServer(root)
  const credentials = new Credentials()
  const streams = new Set<ServerResponse>()
  let port = options.port ?? DEFAULT_PORT
  const startedAt = new Date().toISOString()

  function broadcast(events: ProjectChanged[]): void {
    const chunk = events.map(event => `event: project_changed\ndata: ${JSON.stringify(event)}\n\n`).join('')
    for (const stream of streams) stream.write(chunk)
  }

  function openStream(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, {
      ...BASE_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
    })
    response.write(': connected\n\n')
    streams.add(response)
    request.on('close', () => streams.delete(response))
  }

  function api(request: IncomingMessage, response: ServerResponse, url: URL, path: string[]): void {
    // `item` is the fourth segment: a Todo id, `latest`, or a knowledge entry name.
    const [resource, digest, sub, item, ...rest] = path
    if (resource === 'health' && path.length === 1) {
      return ok(response, {
        data: {
          service: 'contribbot-app-server', version: VERSION, api: 'v1',
          config_schema_version: CONFIG_SCHEMA_VERSION, projects_layout: 'projects/v1',
          data_root: projectDataRoot(root), pid: process.pid, started_at: startedAt,
        },
        problems: [],
      })
    }
    if (resource === 'events' && path.length === 1) return openStream(request, response)
    if (resource === 'projects' && digest === undefined) {
      return ok(response, listProjects(root, parseProjectStatus(url.searchParams.get('status'))))
    }
    if (resource === 'attention' && path.length === 1) return ok(response, getAttention(root))
    if (resource === 'projects' && digest !== undefined && sub === undefined) return ok(response, getProject(root, digest))
    if (resource === 'projects' && digest !== undefined && sub === 'upstream' && path.length === 3) return ok(response, getUpstream(root, digest))
    if (resource === 'projects' && digest !== undefined && sub === 'patrol' && item === 'latest' && path.length === 4) {
      return ok(response, getPatrolLatest(root, digest))
    }
    if (resource === 'projects' && digest !== undefined && sub === 'knowledge' && path.length === 3) return ok(response, getKnowledge(root, digest))
    if (resource === 'projects' && digest !== undefined && sub === 'knowledge' && item !== undefined && path.length === 4) {
      return ok(response, getKnowledgeEntry(root, digest, item))
    }
    if (resource === 'projects' && digest !== undefined && sub === 'todos' && item === undefined) {
      return ok(response, listTodos(root, digest, parseTodoStatus(url.searchParams.get('status'))))
    }
    if (resource === 'projects' && digest !== undefined && sub === 'todos' && item !== undefined && !rest.length) {
      return ok(response, getTodo(root, digest, item))
    }
    throw new ApiError(404, 'not_found', `No endpoint ${url.pathname}.`)
  }

  /** B1/B2: local writes only (design §4.3). Origin was checked in handle(). */
  function write(request: IncomingMessage, response: ServerResponse, method: string, path: string[]): void {
    const [resource, digest, sub, ...rest] = path
    const handler = sub === 'todos' ? todoWrite : sub === 'upstream' ? upstreamWrite : sub === 'knowledge' ? knowledgeWrite : null
    if (resource !== 'projects' || digest === undefined || handler === null) {
      return fail(response, 405, 'method_not_allowed', 'Only the local writes of design §4.3 accept POST.', { allow: 'GET' })
    }
    if (method !== 'POST') return fail(response, 405, 'method_not_allowed', 'Writes use POST.', { allow: 'GET, POST' })
    readJson(request).then((body) => {
      const { status, result } = handler(root, digest, rest, body)
      send(response, status, { data: result.data, problems: result.problems, generated_at: new Date().toISOString() })
    }).catch((error: unknown) => {
      if (response.headersSent) return
      if (error instanceof ApiError) return fail(response, error.status, error.code, error.message)
      fail(response, 500, 'internal_error', error instanceof Error ? error.message : String(error))
    })
  }

  function home(response: ServerResponse, url: URL): void {
    const code = url.searchParams.get('code')
    if (code !== null) {
      const session = credentials.redeem(code)
      if (!session) return fail(response, 401, 'invalid_login_code', 'The login code is wrong or was already used. Restart the app server for a new one.')
      response.writeHead(303, { ...BASE_HEADERS, location: '/', 'set-cookie': credentials.sessionCookie() })
      return void response.end()
    }
    asset(response, '/index.html')
  }

  /** The data-view frontend: a fixed set of files, no data inside; the page reads /api/v1 like any other client. */
  function asset(response: ServerResponse, name: string): void {
    const file = ASSETS[name]
    if (!file) throw new ApiError(404, 'not_found', `No endpoint ${name}.`)
    let body: Buffer
    try { body = readFileSync(new URL(name.slice(1), PUBLIC_DIRECTORY)) }
    catch { throw new ApiError(500, 'frontend_missing', `The data-view file ${name} is missing from this install.`) }
    response.writeHead(200, { ...BASE_HEADERS, ...FRONTEND_HEADERS, 'content-type': file })
    response.end(body)
  }

  function handle(request: IncomingMessage, response: ServerResponse): void {
    if (!hostAllowed(request, port)) return fail(response, 403, 'forbidden_host', 'Host header must be 127.0.0.1 or localhost with this port.')
    const method = request.method ?? 'GET'
    const read = method === 'GET' || method === 'HEAD'
    if (!read && !originAllowed(request, port)) return fail(response, 403, 'forbidden_origin', 'Cross-origin writes are not accepted.')
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`)
    try {
      const path = segments(url.pathname)
      if (path.length === 0) {
        if (!read) return fail(response, 405, 'method_not_allowed', 'Only GET is supported here.', { allow: 'GET' })
        return home(response, url)
      }
      if (path[0] !== 'api') {
        if (!read) return fail(response, 405, 'method_not_allowed', 'Only GET is supported here.', { allow: 'GET' })
        return asset(response, url.pathname)
      }
      if (path[1] !== 'v1') throw new ApiError(404, 'not_found', `No endpoint ${url.pathname}.`)
      if (!credentials.authorized(request)) {
        return fail(response, 401, 'unauthorized', 'Send Authorization: Bearer <token from server.json>, or sign in with the login URL.', { 'www-authenticate': 'Bearer' })
      }
      if (!read) return write(request, response, method, path.slice(2))
      api(request, response, url, path.slice(2))
    }
    catch (error) {
      if (error instanceof ApiError) return fail(response, error.status, error.code, error.message)
      fail(response, 500, 'internal_error', error instanceof Error ? error.message : String(error))
    }
  }

  const server: Server = createServer(handle)
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      reject(error.code === 'EADDRINUSE'
        ? new Error(`Port ${port} is already in use. Stop the other program or pass --port <n>.`)
        : error)
    })
    server.listen(port, '127.0.0.1', () => resolvePromise())
  })
  const address = server.address()
  port = typeof address === 'object' && address ? address.port : port
  const url = `http://127.0.0.1:${port}`

  const watcher = new ChangeWatcher({
    directory: join(projectDataRoot(root), 'projects', 'v1'),
    onChange: broadcast,
    ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
  })
  watcher.start()
  const heartbeat = setInterval(() => {
    for (const stream of streams) stream.write(': keep-alive\n\n')
  }, options.heartbeatMs ?? 25_000)
  heartbeat.unref()

  try {
    writeServerRecord({ pid: process.pid, port, url, token: credentials.token, started_at: startedAt }, root)
  }
  catch (error) {
    watcher.close()
    clearInterval(heartbeat)
    await new Promise(resolvePromise => server.close(resolvePromise))
    throw error
  }

  let closing: Promise<void> | null = null
  return {
    port,
    url,
    loginUrl: `${url}/?code=${credentials.code}`,
    token: credentials.token,
    close() {
      closing ??= new Promise<void>((resolvePromise) => {
        watcher.close()
        clearInterval(heartbeat)
        for (const stream of streams) stream.end()
        streams.clear()
        removeServerRecord(credentials.token, root)
        server.close(() => resolvePromise())
        server.closeAllConnections()
      })
      return closing
    },
  }
}
