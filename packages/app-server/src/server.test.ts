import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { projectDirectory, repositoryDigest, repositoryDisplay, type RepositoryRef } from 'contribbot-core/repository/ref'
import { KnowledgeProposalStore } from 'contribbot-core/knowledge/proposals'
import { UpstreamStore } from 'contribbot-core/upstream/store'
import { remoteEffectId, remoteEffectPaths } from 'contribbot-core/todo/remote-effects'
import { startAppServer, type RunningAppServer } from './server.js'
import { readServerRecord, serverRecordPath } from './state.js'

// Local app API A1 (docs/plans/2026-12-05-local-app-api-design.md §8): reads real project and
// Todo data, rejects requests without a token (401) and forged Host headers (403).

const github = (path: string): RepositoryRef => ({ platform: 'github', instance: 'https://github.com', path })
const alpha = github('octo/alpha')
const beta = github('octo/beta')
const broken = github('octo/broken')

const roots: string[] = []
const servers: RunningAppServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function changes(events: string[]): Array<{ type: string, digest: string, files: string[] }> {
  const lines = events.join('').split('\n')
  lines.pop() // A line still being received has no newline yet.
  return lines.filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
}

function config(repository: RepositoryRef, archived = false) {
  return {
    schema_version: 3, repository,
    lifecycle: archived ? { status: 'archived', archived_at: '2026-12-01T00:00:00Z' } : { status: 'active' },
    parent: { status: 'unknown' }, tracking: { status: 'pending' },
  }
}

function todo(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id, ref: null, title: `Todo ${id}`, type: 'feature', status, difficulty: null, pr: null, branch: null,
    claimed_items: null, created: '2026-12-01', updated: '2026-12-02', executions: [], ...extra,
  }
}

// JSON is valid YAML, so fixtures need no YAML library.
function writeJson(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2))
}

function project(root: string, repository: RepositoryRef, value: unknown = config(repository)): string {
  const directory = projectDirectory(repository, root)
  mkdirSync(directory, { recursive: true })
  writeJson(join(directory, 'config.yaml'), value)
  return directory
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'app-server-'))
  roots.push(root)
  const directory = project(root, alpha)
  writeJson(join(directory, 'todos.yaml'), {
    todos: [
      todo('t-active', 'active', {
        lifecycle_revision: 3,
        executions: [{
          id: 'e-1', goal: 'Ship it', phase: 'execute', next: 'Write the tests', blocked_on: null, evidence: [],
          opened_at: '2026-12-02T00:00:00Z', closed_at: null, outcome: null, outcome_note: '',
        }],
      }),
      todo('t-idea', 'idea'),
      todo('t-done', 'done'),
    ],
  })
  writeJson(join(directory, 'todos.archive.yaml'), { todos: [{ ...todo('t-old', 'done'), archived: '2026-12-03' }] })
  mkdirSync(join(directory, 'patrol', 'runs', 'run-1'), { recursive: true })
  writeFileSync(join(directory, 'patrol', 'runs', 'run-1', 'report.md'), '# Patrol\n')
  writeJson(join(directory, 'patrol', 'latest.json'), { run_id: 'run-1', status: 'completed', recorded_at: '2026-12-04T00:00:00Z' })
  project(root, beta, config(beta, true))
  project(root, broken, { ...config(broken), extra: true })
  return root
}

async function start(root: string): Promise<RunningAppServer> {
  const server = await startAppServer({ root, port: 0, debounceMs: 50 })
  servers.push(server)
  return server
}

interface Reply { status: number, headers: IncomingHttpHeaders, body: string, json: any }

function call(server: RunningAppServer, path: string, options: { method?: string, headers?: Record<string, string>, token?: boolean } = {}): Promise<Reply> {
  const headers: Record<string, string> = { host: `127.0.0.1:${server.port}`, ...options.headers }
  if (options.token !== false) headers.authorization ??= `Bearer ${server.token}`
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.port, path, method: options.method ?? 'GET', headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        let json: unknown = null
        try { json = JSON.parse(body) }
        catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

describe('access control', () => {
  it('rejects /api requests without a valid token', async () => {
    const server = await start(fixture())
    const missing = await call(server, '/api/v1/health', { token: false })
    expect(missing.status).toBe(401)
    expect(missing.json.error.code).toBe('unauthorized')
    expect(missing.headers['www-authenticate']).toBe('Bearer')
    expect((await call(server, '/api/v1/projects', { headers: { authorization: 'Bearer nope' } })).status).toBe(401)
    expect((await call(server, '/api/v1/health')).status).toBe(200)
  })

  it('rejects forged Host headers before anything else', async () => {
    const server = await start(fixture())
    for (const host of ['evil.example', `evil.example:${server.port}`, `127.0.0.1:${server.port + 1}`, '127.0.0.1']) {
      const reply = await call(server, '/api/v1/health', { headers: { host } })
      expect(reply.status, host).toBe(403)
      expect(reply.json.error.code).toBe('forbidden_host')
    }
    expect((await call(server, '/api/v1/health', { headers: { host: `localhost:${server.port}` } })).status).toBe(200)
  })

  it('sends no CORS headers and rejects cross-origin writes', async () => {
    const server = await start(fixture())
    const read = await call(server, '/api/v1/projects', { headers: { origin: 'https://evil.example' } })
    expect(read.headers['access-control-allow-origin']).toBeUndefined()
    const foreign = await call(server, '/api/v1/projects', { method: 'POST', headers: { origin: 'https://evil.example' } })
    expect(foreign.status).toBe(403)
    expect(foreign.json.error.code).toBe('forbidden_origin')
    const own = await call(server, '/api/v1/projects', { method: 'POST', headers: { origin: server.url } })
    expect(own.status).toBe(405)
  })

  it('exchanges the one-time login code for an HttpOnly SameSite=Strict cookie', async () => {
    const server = await start(fixture())
    const code = new URL(server.loginUrl).searchParams.get('code')!
    const login = await call(server, `/?code=${code}`, { token: false })
    expect(login.status).toBe(303)
    const cookie = String(login.headers['set-cookie'])
    expect(cookie).toMatch(/HttpOnly/)
    expect(cookie).toMatch(/SameSite=Strict/)
    const session = cookie.split(';')[0]!
    expect((await call(server, '/api/v1/health', { token: false, headers: { cookie: session } })).status).toBe(200)
    expect((await call(server, `/?code=${code}`, { token: false })).status).toBe(401)
    expect((await call(server, '/api/v1/health', { token: false, headers: { cookie: 'contribbot_session=forged' } })).status).toBe(401)
  })
})

describe('data-view frontend', () => {
  it('serves the fixed frontend files with a same-origin CSP, without data and without signing in', async () => {
    const server = await start(fixture())
    const page = await call(server, '/', { token: false })
    expect(page.status).toBe(200)
    expect(page.headers['content-type']).toMatch(/^text\/html/)
    expect(page.headers['content-security-policy']).toMatch(/default-src 'none'; script-src 'self'/)
    expect(page.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/)
    expect(page.body).toMatch(/<script type="module" src="\/app.js">/)
    expect(page.body).not.toMatch(/octo\/alpha|t-active/)
    for (const [path, type] of [['/app.js', 'text/javascript'], ['/view.js', 'text/javascript'], ['/styles.css', 'text/css'], ['/index.html', 'text/html']] as const) {
      const reply = await call(server, path, { token: false })
      expect(reply.status, path).toBe(200)
      expect(reply.headers['content-type'], path).toContain(type)
    }
    for (const path of ['/package.json', '/../package.json', '/public/app.js', '/src/server.ts', '/%2e%2e/package.json', '/app.js/x']) {
      expect((await call(server, path, { token: false })).status, path).toBe(404)
    }
    expect((await call(server, '/', { token: false, headers: { host: 'evil.example' } })).status).toBe(403)
  })

  it('serves the page script that talks only to this server\'s /api/v1 and writes only by POST', async () => {
    const server = await start(fixture())
    const script = (await call(server, '/app.js', { token: false })).body
    const urls = [...script.matchAll(/fetch\(`([^`]*)`|new EventSource\('([^']*)'\)/g)].map(match => match[1] ?? match[2])
    // api() reads, post() sends the B1 Todo writes; both are relative to this server.
    expect(urls).toEqual(['/api/v1${path}', '/api/v1${path}', '/api/v1/events'])
    expect([...script.matchAll(/method:\s*'([A-Z]+)'/g)].map(match => match[1])).toEqual(['POST'])
    expect(script).not.toMatch(/https?:\/\//)
  })
})

describe('server record', () => {
  it('writes an owner-only server.json, refuses a second instance, and removes it on close', async () => {
    const root = fixture()
    const server = await start(root)
    const record = readServerRecord(root)!
    expect(record).toMatchObject({ pid: process.pid, port: server.port, url: server.url, token: server.token })
    expect(statSync(serverRecordPath(root)).mode & 0o777).toBe(0o600)
    // Same pid counts as this process restarting; simulate another live process.
    writeJson(serverRecordPath(root), { ...record, pid: process.ppid })
    await expect(startAppServer({ root, port: 0 })).rejects.toThrow(/already running/)
    writeJson(serverRecordPath(root), record)
    await server.close()
    expect(existsSync(serverRecordPath(root))).toBe(false)
  })

  it('reports a port that is already taken instead of moving', async () => {
    const first = await start(fixture())
    const other = mkdtempSync(join(tmpdir(), 'app-server-'))
    roots.push(other)
    await expect(startAppServer({ root: other, port: first.port })).rejects.toThrow(/already in use/)
    expect(existsSync(serverRecordPath(other))).toBe(false)
  })
})

describe('read endpoints', () => {
  it('serves health with the data root', async () => {
    const root = fixture()
    const server = await start(root)
    const { json } = await call(server, '/api/v1/health')
    expect(json.data).toMatchObject({ service: 'contribbot-app-server', api: 'v1', data_root: root, config_schema_version: 3 })
    expect(json.problems).toEqual([])
    expect(Number.isFinite(Date.parse(json.generated_at))).toBe(true)
    expect(json.data).not.toHaveProperty('token')
  })

  it('lists projects with Todo counts, patrol status and problems', async () => {
    const server = await start(fixture())
    const active = (await call(server, '/api/v1/projects')).json
    expect(active.data.map((item: any) => item.repository.path)).toEqual(['octo/alpha'])
    const [first] = active.data
    expect(first).toMatchObject({
      digest: repositoryDigest(alpha), mode: 'none', lifecycle: { status: 'active' },
      todos: { total: 3, by_status: { active: 1, idea: 1, done: 1, backlog: 0, paused: 0, cancelled: 0 } },
      patrol: { run_id: 'run-1', status: 'completed', recorded_at: '2026-12-04T00:00:00Z' },
    })
    expect(active.problems).toEqual([expect.objectContaining({ code: 'config_invalid', digest: repositoryDigest(broken) })])
    const all = (await call(server, '/api/v1/projects?status=all')).json
    expect(all.data.map((item: any) => item.repository.path)).toEqual(['octo/alpha', 'octo/beta'])
    expect(all.data[1].patrol).toEqual({ run_id: null, status: 'not_run', recorded_at: null })
    expect((await call(server, '/api/v1/projects?status=archived')).json.data).toHaveLength(1)
    expect((await call(server, '/api/v1/projects?status=nope')).json.error.code).toBe('invalid_status')
  })

  it('reports unreadable Todo and patrol data instead of zeros', async () => {
    const root = fixture()
    const directory = projectDirectory(alpha, root)
    writeFileSync(join(directory, 'todos.yaml'), 'todos: [{status: pr_submitted}]')
    writeFileSync(join(directory, 'patrol', 'latest.json'), '{"run_id": "../x"}')
    const server = await start(root)
    const { json } = await call(server, '/api/v1/projects')
    expect(json.data[0].todos).toBeNull()
    expect(json.data[0].patrol).toBeNull()
    expect(json.problems.map((item: any) => item.code).sort()).toEqual(['config_invalid', 'patrol_data_unreadable', 'todo_data_unreadable'])
    const todos = (await call(server, `/api/v1/projects/${repositoryDigest(alpha)}/todos`)).json
    expect(todos.data).toBeNull()
    expect(todos.problems.map((item: any) => item.code)).toContain('todo_data_unreadable')
  })

  it('serves one project by digest', async () => {
    const server = await start(fixture())
    const { json } = await call(server, `/api/v1/projects/${repositoryDigest(alpha)}`)
    expect(json.data.config).toEqual(config(alpha))
    expect(json.problems).toEqual([])
    expect((await call(server, '/api/v1/projects/not-a-digest')).json.error.code).toBe('invalid_digest')
    expect((await call(server, `/api/v1/projects/${'0'.repeat(64)}`)).status).toBe(404)
    const bad = await call(server, `/api/v1/projects/${repositoryDigest(broken)}`)
    expect(bad.status).toBe(422)
    expect(bad.json.error.code).toBe('project_unreadable')
  })

  it('lists Todos with their current execution and filters by status', async () => {
    const server = await start(fixture())
    const base = `/api/v1/projects/${repositoryDigest(alpha)}/todos`
    const { json } = await call(server, base)
    expect(json.data.map((item: any) => item.id)).toEqual(['t-active', 't-idea', 't-done'])
    expect(json.data[0]).toMatchObject({
      status: 'active', lifecycle_revision: 3,
      execution: { id: 'e-1', phase: 'execute', next: 'Write the tests', managed: false },
    })
    expect(json.data[1]).toMatchObject({ lifecycle_revision: 0, execution: null })
    expect((await call(server, `${base}?status=idea`)).json.data.map((item: any) => item.id)).toEqual(['t-idea'])
    expect((await call(server, `${base}?status=pr_submitted`)).json.error.code).toBe('invalid_status')
  })

  it('serves one Todo from the list or the archive', async () => {
    const server = await start(fixture())
    const base = `/api/v1/projects/${repositoryDigest(alpha)}/todos`
    const current = (await call(server, `${base}/t-active`)).json.data
    expect(current.archived).toBe(false)
    expect(current.todo.executions).toHaveLength(1)
    expect(current.summary.id).toBe('t-active')
    expect((await call(server, `${base}/t-old`)).json.data).toMatchObject({ archived: true, todo: { status: 'done' } })
    const missing = await call(server, `${base}/t-missing`)
    expect(missing.status).toBe(404)
    expect(missing.json.error.code).toBe('todo_not_found')
    expect((await call(server, '/api/v1/elsewhere')).status).toBe(404)
  })

  it('adds the sourced next suggestion, with unsettled remote effects first', async () => {
    const root = fixture()
    const directory = projectDirectory(alpha, root)
    const server = await start(root)
    const base = `/api/v1/projects/${repositoryDigest(alpha)}/todos`
    expect((await call(server, `${base}/t-idea`)).json.data.next_suggestion).toMatchObject({ action: 'activate', workspace_observation: 'not_observed' })
    const legacy = (await call(server, `${base}/t-active`)).json.data.next_suggestion
    expect(legacy).toMatchObject({ action: 'propose_plan', recorded_next: 'Write the tests' })

    const request = { kind: 'pr' as const, execution_id: 'e-1', repo: alpha, payload: { title: 'T', head: 'h', base: 'main', body: '', draft: false } }
    const id = remoteEffectId('t-active', request)
    const { root: operations, path } = remoteEffectPaths(directory, 't-active')
    mkdirSync(operations, { recursive: true })
    writeJson(path, { version: 1, todo_id: 't-active', effects: [{ id, request, state: 'pending', started_at: '2026-12-05T00:00:00.000Z', receipt: null }] })
    const pending = (await call(server, `${base}/t-active`)).json.data.next_suggestion
    expect(pending.action).toBe('recover_pending')
    expect(pending.sources).toContainEqual({ kind: 'remote_effect', id, at: '2026-12-05T00:00:00.000Z' })

    writeFileSync(path, '{"version":1,"todo_id":"someone-else","effects":[]}')
    const unreadable = (await call(server, `${base}/t-active`)).json
    expect(unreadable.data.next_suggestion).toBeNull()
    expect(unreadable.problems.map((item: any) => item.code)).toContain('remote_effects_unreadable')
  })
})

describe('A2 read endpoints', () => {
  const upstreamRepo = github('vendor/lib')

  function richFixture(): string {
    const root = fixture()
    const directory = projectDirectory(alpha, root)
    writeJson(join(directory, 'todos.yaml'), { todos: [todo('t-ref', 'active', { ref: '#281' }), todo('t-none', 'idea')] })
    mkdirSync(join(directory, 'todos'))
    writeFileSync(join(directory, 'todos', '281.md'), '# Issue 281\n\nPR review notes\n')
    const upstream = new UpstreamStore(directory)
    upstream.addVersion(upstreamRepo, 'v2.0.0', [{ title: 'New API', type: 'feature' }])
    upstream.updateVersionItem(upstreamRepo, 'v2.0.0', 0, { status: 'pr_submitted', pr: 12 })
    upstream.addDailyCommits(upstreamRepo, [
      { sha: 'a1', message: 'feat: x', type: 'feat', date: '2026-12-09' },
      { sha: 'b2', message: 'ci: y', type: 'ci', date: '2026-12-09' },
    ])
    upstream.updateDailyCommit(upstreamRepo, 'b2', { action: 'skip' })
    mkdirSync(join(directory, 'knowledge', 'testing'), { recursive: true })
    writeFileSync(join(directory, 'knowledge', 'testing', 'README.md'), '---\ndescription: How we test\n---\n# Testing\n')
    new KnowledgeProposalStore(directory).add({ repo: alpha, target: 'testing', action: 'append', source_type: 'manual',
      source_ref: null, title: 'More tests', rationale: 'Seen twice', proposed_content: 'More\n' })
    return root
  }

  it('returns the Todo implementation record with the Todo', async () => {
    const server = await start(richFixture())
    const base = `/api/v1/projects/${repositoryDigest(alpha)}/todos`
    expect((await call(server, `${base}/t-ref`)).json.data.record).toBe('# Issue 281\n\nPR review notes\n')
    expect((await call(server, `${base}/t-none`)).json.data.record).toBeNull()
  })

  it('serves upstream sources with the commits still awaiting a decision', async () => {
    const server = await start(richFixture())
    const { json } = await call(server, `/api/v1/projects/${repositoryDigest(alpha)}/upstream`)
    expect(json.data.tracking).toEqual({ status: 'pending' })
    expect(json.data.sources).toHaveLength(1)
    const [source] = json.data.sources
    expect(source.display).toBe('github://github.com/vendor/lib')
    expect(source.versions[0].items[0]).toMatchObject({ status: 'pr_submitted', pr: 12 })
    expect(source.daily.total).toBe(2)
    expect(source.daily.pending.map((commit: any) => commit.sha)).toEqual(['a1'])
  })

  it('serves the latest patrol with its report', async () => {
    const server = await start(richFixture())
    const { json } = await call(server, `/api/v1/projects/${repositoryDigest(alpha)}/patrol/latest`)
    expect(json.data).toEqual({ run_id: 'run-1', status: 'completed', recorded_at: '2026-12-04T00:00:00Z', report: '# Patrol\n' })
    const none = (await call(server, `/api/v1/projects/${repositoryDigest(beta)}/patrol/latest`)).json
    expect(none.data.status).toBe('not_run')
  })

  it('serves knowledge entries, pending proposals and one entry', async () => {
    const server = await start(richFixture())
    const base = `/api/v1/projects/${repositoryDigest(alpha)}/knowledge`
    const { json } = await call(server, base)
    expect(json.data.entries).toEqual([{ name: 'testing', description: 'How we test' }])
    expect(json.data.proposals.counts.pending).toBe(1)
    expect(json.data.proposals.pending[0]).toMatchObject({ target: 'testing', title: 'More tests', evidence_count: 1 })
    // B2: reviewing from the page means seeing what would be written before applying it.
    expect(json.data.proposals.pending[0].proposed_content).toBe('More\n')
    expect((await call(server, `${base}/testing`)).json.data.content).toMatch(/# Testing/)
    expect((await call(server, `${base}/missing`)).status).toBe(404)
    expect((await call(server, `${base}/..%2Fescape`)).json.error.code).toBe('invalid_knowledge_name')
  })

  it('splits attention into needs_you and waiting across active projects', async () => {
    const server = await start(richFixture())
    const { json } = await call(server, '/api/v1/attention')
    const needs = json.data.needs_you.map((item: any) => item.type).sort()
    expect(needs).toEqual(['data_problem', 'knowledge_proposal_pending', 'tracking_pending'])
    expect(json.data.waiting.map((item: any) => item.type)).toEqual(['upstream_pr_submitted'])
    for (const item of json.data.waiting) {
      expect(item.waiting_on.trim()).not.toBe('')
      expect(item.reason.trim()).not.toBe('')
    }
    // The archived project is left out; the broken one shows up as a data problem.
    expect(json.data.needs_you.find((item: any) => item.type === 'data_problem').digest).toBe(repositoryDigest(broken))
    expect(json.data.needs_you.every((item: any) => item.digest !== repositoryDigest(beta))).toBe(true)
  })
})

// Carried over from the removed packages/web tests (local app API design A3).
describe('read hardening carried over from the old Web UI', () => {
  function emptyRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'app-server-'))
    roots.push(root)
    return root
  }

  it('keeps distinct digests for repositories whose display labels collide', async () => {
    const root = emptyRoot()
    const repositories: RepositoryRef[] = [
      { platform: 'gitlab', instance: 'https://code.example.invalid/x', path: 'gitlab/team/ui' },
      { platform: 'gitlab', instance: 'https://code.example.invalid/x/gitlab', path: 'team/ui' },
      { platform: 'github', instance: 'https://code.example.invalid/x/gitlab', path: 'team/ui' },
    ]
    for (const repository of repositories) project(root, repository)
    expect(repositoryDisplay(repositories[0]!)).toBe(repositoryDisplay(repositories[1]!))
    const { json } = await call(await start(root), '/api/v1/projects')
    expect(json.data).toHaveLength(3)
    expect(new Set(json.data.map((item: any) => item.digest)).size).toBe(3)
    for (const item of json.data) expect(item.digest).toBe(repositoryDigest(item.repository))
    expect(json.problems).toEqual([])
  })

  it('marks malformed, traversing or missing patrol reports unreadable and never reads outside', async () => {
    const root = emptyRoot()
    writeFileSync(join(root, 'outside.md'), 'must not appear')
    const repos = Object.fromEntries(['healthy', 'malformed', 'missing', 'traversal', 'not-run', 'old-report'].map(name => [name, github(`team/${name}`)]))
    for (const [name, repository] of Object.entries(repos)) {
      const directory = project(root, repository)
      mkdirSync(join(directory, 'patrol'), { recursive: true })
      if (name === 'not-run') continue
      if (name === 'old-report') { writeFileSync(join(directory, 'patrol', 'latest.md'), 'Retained report'); continue }
      const latest = { run_id: name === 'traversal' ? '../../../../outside' : 'run-1', status: 'succeeded', recorded_at: '2026-10-02T00:00:00Z', report: '../../outside.md' }
      writeFileSync(join(directory, 'patrol', 'latest.json'), name === 'malformed' ? '{bad' : JSON.stringify(latest))
      if (name === 'healthy') {
        mkdirSync(join(directory, 'patrol', 'runs', 'run-1'), { recursive: true })
        writeFileSync(join(directory, 'patrol', 'runs', 'run-1', 'report.md'), 'Real patrol report')
      }
    }
    const server = await start(root)
    const patrol = async (name: string) => (await call(server, `/api/v1/projects/${repositoryDigest(repos[name]!)}/patrol/latest`)).json
    expect((await patrol('healthy')).data).toMatchObject({ status: 'succeeded', report: 'Real patrol report' })
    expect((await patrol('not-run')).data).toMatchObject({ status: 'not_run' })
    expect((await patrol('old-report')).data).toMatchObject({ status: 'unknown', report: 'Retained report' })
    for (const name of ['malformed', 'missing', 'traversal']) {
      const reply = await patrol(name)
      expect(reply.data, name).toBeNull()
      expect(reply.problems[0].code, name).toBe('patrol_data_unreadable')
    }
    const list = await call(server, '/api/v1/projects')
    expect(list.body).not.toContain('must not appear')
  })

  it('never follows a linked patrol directory out of the project', async () => {
    const root = emptyRoot()
    const directory = project(root, alpha)
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'latest.md'), 'outside-secret-fixture')
    try { symlinkSync(outside, join(directory, 'patrol'), process.platform === 'win32' ? 'junction' : 'dir') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM' || (error as NodeJS.ErrnoException).code === 'EACCES') return
      throw error
    }
    const server = await start(root)
    const reply = await call(server, `/api/v1/projects/${repositoryDigest(alpha)}/patrol/latest`)
    expect(reply.json.data).toBeNull()
    expect(reply.json.problems[0].code).toBe('patrol_data_unreadable')
    expect(reply.body).not.toContain('outside-secret-fixture')
    expect((await call(server, '/api/v1/projects')).body).not.toContain('outside-secret-fixture')
  })
})

describe('change events', () => {
  it('pushes project_changed within a second of a data change, without lock or temp files', async () => {
    const root = fixture()
    const server = await start(root)
    const events: string[] = []
    const done = new Promise<void>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port: server.port, path: '/api/v1/events',
        headers: { host: `127.0.0.1:${server.port}`, authorization: `Bearer ${server.token}` },
      }, (res) => {
        expect(res.headers['content-type']).toMatch(/text\/event-stream/)
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          events.push(chunk)
          if (chunk.startsWith(': connected')) {
            setTimeout(() => {
              const directory = projectDirectory(alpha, root)
              mkdirSync(join(directory, '.locks'))
              writeFileSync(join(directory, '.locks', 'todos.1.ticket.json'), '{}')
              writeFileSync(join(directory, 'todos.yaml.tmp'), '')
              writeJson(join(directory, 'todos.yaml'), { todos: [] })
            }, 50)
          }
          // macOS (FSEvents) may first report files the fixture wrote just before the watch began;
          // events are only hints, so wait for the one that carries this write.
          if (changes(events).some(change => change.files.includes('todos.yaml'))) {
            req.destroy()
            resolve()
          }
        })
      })
      req.on('error', error => (error as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(error))
      req.end()
    })
    const started = Date.now()
    await done
    expect(Date.now() - started).toBeLessThan(1500)
    const all = changes(events)
    const change = all.find(item => item.files.includes('todos.yaml'))!
    expect(change.type).toBe('project_changed')
    expect(change.digest).toBe(repositoryDigest(alpha))
    for (const change of all) {
      expect(change.files.filter(file => file.startsWith('.locks') || file.endsWith('.tmp'))).toEqual([])
    }
  })

  it('needs a token for the event stream', async () => {
    const server = await start(fixture())
    expect((await call(server, '/api/v1/events', { token: false })).status).toBe(401)
  })
})

