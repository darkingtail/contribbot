import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { build } from '../scripts/build.mjs'
import { follow, read, readServer } from '../src/worker.mjs'

const TOKEN = 'test-token-not-a-secret'

async function fixture(t, handler, pid = process.pid) {
  const root = mkdtempSync(join(tmpdir(), 'orca-plugin-'))
  const seen = []
  const server = createServer((request, response) => {
    seen.push({ url: request.url, method: request.method, authorization: request.headers.authorization })
    handler(request, response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'app', 'server.json'), JSON.stringify({ pid, port: server.address().port, token: TOKEN }))
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, seen }
}

test('a read carries the token in the header only and returns status and body', async (t) => {
  const { root, seen } = await fixture(t, (_, response) => response.writeHead(422).end('{"error":{}}'))
  assert.deepEqual(await read(root, '/api/v1/projects?status=active'), { status: 422, body: '{"error":{}}' })
  assert.deepEqual(seen, [{ url: '/api/v1/projects?status=active', method: 'GET', authorization: `Bearer ${TOKEN}` }])
})

test('paths that leave the API or the server are refused before any request', async (t) => {
  const { root, seen } = await fixture(t, (_, response) => response.end('{}'))
  for (const path of ['http://example.com/api/v1/x', '//example.com/api/v1/x', '/api/v1/../../', '/?code=x', '/api/v1/events', '/api/v1/%2e%2e/%2e%2e/x', undefined, { a: 1 }]) {
    assert.equal((await read(root, path)).status, 400, String(path))
  }
  assert.equal(seen.length, 0)
})

test('a redirect is not followed, and an oversized answer is refused', async (t) => {
  const { root, seen } = await fixture(t, (request, response) => {
    if (request.url.endsWith('/move')) response.writeHead(302, { location: '/api/v1/other' }).end()
    else response.end('x'.repeat(1_100_000))
  })
  assert.equal((await read(root, '/api/v1/move')).status, 503)
  assert.equal((await read(root, '/api/v1/big')).status, 502)
  assert.deepEqual(seen.map(entry => entry.url), ['/api/v1/move', '/api/v1/big'])
})

test('no server, or a record left by a dead process, is reported without sending the token', async (t) => {
  const { root, seen } = await fixture(t, (_, response) => response.end('{}'), 2 ** 30)
  assert.throws(() => readServer(root), /has stopped/)
  assert.equal((await read(root, '/api/v1/projects')).status, 503)
  assert.equal(seen.length, 0)
  assert.throws(() => readServer(join(root, 'missing')), /not running/)
})

test('change events are followed, including one split across chunks', async (t) => {
  const { root } = await fixture(t, (_, response) => {
    response.write(': connected\n\nevent: project_changed\nda')
    setTimeout(() => response.write('ta: {"digest":"abc"}\n\n'), 20)
  })
  const stop = new AbortController()
  const states = []
  const data = await new Promise((resolve) => {
    void follow(root, { signal: stop.signal, onChange: resolve, onState: state => states.push(state) })
  })
  stop.abort()
  assert.equal(data, '{"digest":"abc"}')
  assert.deepEqual(states, [true])
})

test('the bridge sends reads to the worker and refuses writes', async () => {
  const requests = []
  const window = {
    fetch: () => { throw new Error('native fetch must not be used') },
    orca: { plugin: { request: async (name, input) => { requests.push([name, input]); return { status: 200, body: '{"data":1}' } } } },
  }
  vm.runInNewContext(readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8'), { window, Response, EventTarget, Event })
  const reply = await window.fetch('/api/v1/projects', { headers: {} })
  assert.deepEqual(await reply.json(), { data: 1 })
  assert.equal((await window.fetch('/api/v1/projects/x/todos', { method: 'POST', body: '{}' })).status, 405)
  assert.equal(JSON.stringify(requests), '[["api.read",{"path":"/api/v1/projects"}]]')
})

test('the build reuses the data view unchanged and carries no credential', (t) => {
  const output = join(mkdtempSync(join(tmpdir(), 'orca-build-')), 'dist')
  t.after(() => rmSync(join(output, '..'), { recursive: true, force: true }))
  build({ output })
  const source = name => readFileSync(new URL(`../../app-server/public/${name}`, import.meta.url), 'utf8')
  for (const name of ['app.js', 'view.js', 'styles.css']) assert.equal(readFileSync(join(output, name), 'utf8'), source(name))
  const html = readFileSync(join(output, 'index.html'), 'utf8')
  assert.ok(html.indexOf('/bridge.js') < html.indexOf('/app.js'))
  assert.ok(!existsSync(join(output, 'data-root.json')))
  assert.ok(!readdirSync(output).includes('server.json'))
  build({ output, dataRoot: '/tmp/example' })
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'data-root.json'), 'utf8')), { dataRoot: '/tmp/example' })
})
