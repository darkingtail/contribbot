import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { projectDirectory, repositoryDigest, type RepositoryRef } from 'contribbot-core/repository/ref'
import { KnowledgeProposalStore } from 'contribbot-core/knowledge/proposals'
import { startAppServer, type RunningAppServer } from './server.js'

// Local app API B1 (docs/plans/2026-12-05-local-app-api-design.md §4.3): local Todo writes through
// core's Todo service, gated by lifecycle revision (and status for status changes), with Origin,
// token and JSON content-type checks. No write may start a network request.

const alpha: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'octo/alpha' }
const digest = repositoryDigest(alpha)
const roots: string[] = []
const servers: RunningAppServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ID = {
  idea: 't-00000000-0000-4000-8000-000000000001',
  done: 't-00000000-0000-4000-8000-000000000002',
  managed: 't-00000000-0000-4000-8000-000000000003',
}

function todo(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id, ref: `ref-${id.slice(-1)}`, title: `Todo ${id.slice(-1)}`, type: 'feature', status, difficulty: null, pr: null,
    branch: null, claimed_items: null, created: '2026-12-01', updated: '2026-12-02', executions: [], ...extra,
  }
}

async function start(): Promise<{ server: RunningAppServer, directory: string }> {
  const root = mkdtempSync(join(tmpdir(), 'app-writes-'))
  roots.push(root)
  const directory = projectDirectory(alpha, root)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'config.yaml'), JSON.stringify({
    schema_version: 3, repository: alpha, lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
  }))
  writeFileSync(join(directory, 'todos.yaml'), JSON.stringify({
    todos: [todo(ID.idea, 'idea', { lifecycle_revision: 2 }), todo(ID.done, 'done')],
  }))
  const server = await startAppServer({ root, port: 0, debounceMs: 50 })
  servers.push(server)
  return { server, directory }
}

interface Reply { status: number, json: any }

function post(server: RunningAppServer, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return send(server, 'POST', path, text, { 'content-type': 'application/json', ...headers })
}

function get(server: RunningAppServer, path: string): Promise<Reply> {
  return send(server, 'GET', path, undefined, {})
}

function send(server: RunningAppServer, method: string, path: string, body: string | undefined, extra: Record<string, string>): Promise<Reply> {
  const headers: Record<string, string> = { host: `127.0.0.1:${server.port}`, authorization: `Bearer ${server.token}`, ...extra }
  for (const [key, value] of Object.entries(headers)) if (value === '') delete headers[key]
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.port, path: `/api/v1/projects/${digest}${path}`, method, headers }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        let json: unknown = null
        try { json = JSON.parse(data) }
        catch {}
        resolve({ status: res.statusCode ?? 0, json })
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('B1 Todo writes', () => {
  it('adds a Todo without an issue ref, once per request id, and refuses issue refs', async () => {
    const { server, directory } = await start()
    const created = await post(server, '/todos', { text: 'Tidy the docs index', request_id: 'r-1' })
    expect(created.status, JSON.stringify(created.json)).toBe(201)
    expect(created.json.data.outcome).toBe('created')
    expect(created.json.data.todo).toMatchObject({ ref: 'tidy-docs-index', title: 'Tidy the docs index', type: 'chore', status: 'idea', lifecycle_revision: 0 })
    expect(existsSync(join(directory, 'todos', 'tidy-docs-index.md'))).toBe(true)

    const again = await post(server, '/todos', { text: 'Tidy the docs index', request_id: 'r-1' })
    expect(again.status).toBe(200)
    expect(again.json.data).toMatchObject({ outcome: 'already_added', todo: { id: created.json.data.todo.id } })
    expect((await post(server, '/todos', { text: 'Something else', request_id: 'r-1' })).status).toBe(422)

    for (const body of [{ text: '#12 fix the crash' }, { text: 'Fix the crash', ref: '12' }, { text: 'x', ref: '#12' }]) {
      const refused = await post(server, '/todos', body)
      expect(refused.status, JSON.stringify(body)).toBe(422)
      expect(refused.json.error.message).toMatch(/through the agent/)
    }
    expect((await post(server, '/todos', { text: '' })).json.error.code).toBe('invalid_request')
    expect((await post(server, '/todos', { text: 'x', extra: 1 })).json.error.code).toBe('invalid_request')
    expect((await get(server, '/todos')).json.data).toHaveLength(3)
  })

  it('changes status only from the status and revision the caller saw', async () => {
    const { server } = await start()
    const path = `/todos/${ID.idea}/status`
    const stale = await post(server, path, { status: 'active', expected_status: 'backlog', expected_lifecycle_revision: 2 })
    expect(stale.status).toBe(409)
    expect(stale.json.error.code).toBe('conflict')
    expect((await post(server, path, { status: 'active', expected_status: 'idea', expected_lifecycle_revision: 1 })).status).toBe(409)

    const moved = await post(server, path, { status: 'backlog', expected_status: 'idea', expected_lifecycle_revision: 2 })
    expect(moved.status).toBe(200)
    expect(moved.json.data).toMatchObject({ changed: true, todo: { status: 'backlog', lifecycle_revision: 2 } })
    // The same request again is now stale, not a silent repeat.
    expect((await post(server, path, { status: 'backlog', expected_status: 'idea', expected_lifecycle_revision: 2 })).status).toBe(409)

    for (const status of ['done', 'cancelled', 'paused']) {
      const refused = await post(server, path, { status, expected_status: 'backlog', expected_lifecycle_revision: 2 })
      expect(refused.status, status).toBe(422)
      expect(refused.json.error.code).toBe('invalid_request')
    }
    const ended = await post(server, `/todos/${ID.done}/status`, { status: 'active', expected_status: 'done', expected_lifecycle_revision: 0 })
    expect(ended.status).toBe(422)
    expect(ended.json.error.message).toMatch(/Reopen/)
    expect((await post(server, `/todos/t-missing/status`, { status: 'idea', expected_status: 'idea', expected_lifecycle_revision: 0 })).status).toBe(404)
  })

  it('appends a note to the record once', async () => {
    const { server, directory } = await start()
    const path = `/todos/${ID.idea}/notes`
    expect((await post(server, path, { note: 'Asked upstream first.', expected_lifecycle_revision: 2 })).json.data.result).toBe('appended')
    expect((await post(server, path, { note: 'Asked upstream first.', expected_lifecycle_revision: 2 })).json.data.result).toBe('already_recorded')
    expect((await post(server, path, { note: 'Late.', expected_lifecycle_revision: 1 })).status).toBe(409)
    const record = readFileSync(join(directory, 'todos', 'ref-1.md'), 'utf8')
    expect(record.split('Asked upstream first.')).toHaveLength(2)
    const detail = await get(server, `/todos/${ID.idea}`)
    expect(detail.json.data.record).toContain('Asked upstream first.')
  })

  it('cancels with a decision, then archives only through a previewed snapshot', async () => {
    const { server } = await start()
    const cancel = `/todos/${ID.idea}/cancel`
    expect((await post(server, cancel, { expected_lifecycle_revision: 2 })).status).toBe(422)
    expect((await post(server, cancel, { expected_lifecycle_revision: 1, decision: 'Not needed.' })).status).toBe(409)
    const cancelled = await post(server, cancel, { expected_lifecycle_revision: 2, decision: 'Not needed.' })
    expect(cancelled.json.data.todo.status).toBe('cancelled')
    expect((await post(server, cancel, { expected_lifecycle_revision: 2, decision: 'Not needed.' })).status).toBe(200)
    expect((await post(server, cancel, { expected_lifecycle_revision: 2, decision: 'Other reason.' })).status).toBe(409)

    const preview = await post(server, '/todos/archive/preview', {})
    expect(preview.status).toBe(200)
    expect(preview.json.data.eligible.map((item: any) => item.todo_id).sort()).toEqual([ID.idea, ID.done])
    expect((await get(server, '/todos')).json.data).toHaveLength(2)

    const wrong = { todo_id: ID.idea, snapshot: 'f'.repeat(64) }
    const mismatch = await post(server, '/todos/archive', { selections: [wrong] })
    expect(mismatch.json.data.results).toEqual([{ todo_id: ID.idea, result: 'failed', note: expect.stringMatching(/changed after preview/), conflict: true }])
    expect((await post(server, '/todos/archive', [wrong])).status).toBe(422)

    const chosen = preview.json.data.eligible.filter((item: any) => item.todo_id === ID.idea)
    const archived = await post(server, '/todos/archive', { selections: chosen })
    expect(archived.json.data.results[0]).toMatchObject({ result: 'success', conflict: false })
    expect((await get(server, `/todos/${ID.idea}`)).json.data.archived).toBe(true)
    expect((await get(server, '/todos')).json.data.map((item: any) => item.id)).toEqual([ID.done])
    expect((await post(server, `/todos/${ID.idea}/notes`, { note: 'x', expected_lifecycle_revision: 2 })).status).toBe(409)
  })

  it('accepts writes only as same-origin JSON with a token, and only on the Todo endpoints', async () => {
    const { server } = await start()
    const body = { text: 'Origin check' }
    expect((await post(server, '/todos', body, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post(server, '/todos', body, { origin: `http://localhost:${server.port}` })).status).toBe(201)
    expect((await post(server, '/todos', body, { authorization: '' })).status).toBe(401)
    expect((await post(server, '/todos', 'text=x', { 'content-type': 'application/x-www-form-urlencoded' })).status).toBe(415)
    expect((await post(server, '/todos', 'text=x', { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await post(server, '/todos', '{not json')).status).toBe(400)
    expect((await post(server, '/todos', { text: 'x'.repeat(300 * 1024) })).status).toBe(413)
    expect((await post(server, '/upstream', {})).status).toBe(404)
    expect((await post(server, '/patrol', {})).status).toBe(405)
    expect((await send(server, 'PUT', '/todos', '{}', { 'content-type': 'application/json' })).status).toBe(405)
    expect((await post(server, `/todos/${ID.idea}/delete`, {})).status).toBe(404)
  })
})

describe('B1 concurrency: the API and another process write the same Todo', () => {
  it('loses no note and lets exactly one of two racing status changes through', async () => {
    const { server, directory } = await start()
    const writer = fileURLToPath(new URL('../test/fixtures/todo-writer.mjs', import.meta.url))
    const rounds = 12
    const child = (label: string) => new Promise<{ changes: number, conflicts: number }>((resolve, reject) => {
      const process_ = spawn(process.execPath, [writer, directory, ID.idea, label, String(rounds)], { windowsHide: true })
      let stdout = ''
      let stderr = ''
      process_.stdout.on('data', chunk => { stdout += chunk })
      process_.stderr.on('data', chunk => { stderr += chunk })
      process_.on('error', reject)
      process_.on('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)))
    })
    const api = async () => {
      let changes = 0
      let conflicts = 0
      for (let index = 0; index < rounds; index++) {
        const current = (await get(server, `/todos/${ID.idea}`)).json.data.todo
        const revision = current.lifecycle_revision ?? 0
        expect((await post(server, `/todos/${ID.idea}/notes`, { note: `api note ${index}`, expected_lifecycle_revision: revision })).status).toBe(200)
        const next = current.status === 'idea' ? 'backlog' : 'idea'
        const reply = await post(server, `/todos/${ID.idea}/status`, { status: next, expected_status: current.status, expected_lifecycle_revision: revision })
        if (reply.status === 409) conflicts++
        else {
          expect(reply.status, JSON.stringify(reply.json)).toBe(200)
          if (reply.json.data.changed) changes++
        }
      }
      return { changes, conflicts }
    }
    const results = await Promise.all([api(), child('mcp-a'), child('mcp-b')])
    const record = readFileSync(join(directory, 'todos', 'ref-1.md'), 'utf8')
    for (const label of ['api', 'mcp-a', 'mcp-b']) {
      for (let index = 0; index < rounds; index++) expect(record.split(`${label} note ${index}\n`), `${label} ${index}`).toHaveLength(2)
    }
    // Every accepted change flipped the status once; a lost update would break the parity.
    const changes = results.reduce((sum, result) => sum + result.changes, 0)
    const final = (await get(server, `/todos/${ID.idea}`)).json.data.todo.status
    expect(final).toBe(changes % 2 === 0 ? 'idea' : 'backlog')
    expect(changes + results.reduce((sum, result) => sum + result.conflicts, 0)).toBe(rounds * 3)
  }, 60_000)
})

describe('B2 local reviews: upstream skip and knowledge proposals', () => {
  const vendor: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'vendor/lib' }
  const source = repositoryDigest(vendor)
  const sha = (n: number) => String(n).repeat(40)

  function upstream(directory: string): void {
    const commit = (n: number, action: string | null) => ({ sha: sha(n), message: `feat: change ${n}`, type: 'feat', date: '2026-12-01', action, ref: null })
    writeFileSync(join(directory, 'upstream.yaml'), JSON.stringify({
      schema_version: 1,
      sources: { [source]: { repository: vendor, versions: [], daily: { last_checked: '2026-12-01', commits: [commit(1, null), commit(2, null), commit(3, 'issue')] } } },
    }))
  }

  it('skips an undecided daily commit only from the view the caller saw', async () => {
    const { server, directory } = await start()
    upstream(directory)
    const listed = await get(server, '/upstream')
    expect(listed.json.data.sources[0]).toMatchObject({ digest: source, daily: { total: 3 } })
    expect(listed.json.data.sources[0].daily.pending.map((commit: any) => commit.sha)).toEqual([sha(1), sha(2)])

    const skipped = await post(server, `/upstream/daily/${sha(1)}/skip`, { source, expected_action: null })
    expect(skipped.status, JSON.stringify(skipped.json)).toBe(200)
    expect(skipped.json.data).toMatchObject({ changed: true, commit: { sha: sha(1), action: 'skip' } })
    expect((await post(server, `/upstream/daily/${sha(1)}/skip`, { source, expected_action: null })).json.data.changed).toBe(false)
    const stale = await post(server, `/upstream/daily/${sha(3)}/skip`, { source, expected_action: null })
    expect(stale.status).toBe(409)
    expect(stale.json.error.message).toMatch(/is issue, not undecided/)
    expect((await post(server, `/upstream/daily/${sha(4)}/skip`, { source, expected_action: null })).status).toBe(404)
    expect((await post(server, `/upstream/daily/${sha(2)}/skip`, { source: 'f'.repeat(64), expected_action: null })).status).toBe(404)
    expect((await post(server, `/upstream/daily/${sha(2)}/skip`, { source })).status).toBe(422)
    expect((await post(server, `/upstream/daily/${sha(2).slice(0, 7)}/skip`, { source, expected_action: null })).status).toBe(422)
    expect((await post(server, `/upstream/daily/${sha(2)}/issue`, { source, expected_action: null })).status).toBe(404)
    expect((await get(server, '/upstream')).json.data.sources[0].daily.pending.map((commit: any) => commit.sha)).toEqual([sha(2)])
  })

  it('applies or rejects a pending proposal once; the knowledge file follows the recorded status', async () => {
    const { server, directory } = await start()
    const store = new KnowledgeProposalStore(directory)
    const input = (target: string, action: 'create' | 'revise') => ({
      repo: alpha, target, action, source_type: 'manual' as const, title: `About ${target}`, rationale: 'Seen twice.', proposed_content: `# ${target}\n\nUse the fixture.\n`,
    })
    const create = store.add(input('testing', 'create'))
    const revise = store.add(input('missing', 'revise'))
    const rejectMe = store.add(input('style', 'create'))

    const listed = await get(server, '/knowledge')
    expect(listed.json.data.proposals.pending.map((item: any) => item.id)).toEqual([create.id, revise.id, rejectMe.id])
    expect(listed.json.data.proposals.pending[0].proposed_content).toContain('Use the fixture.')

    const applied = await post(server, `/knowledge/proposals/${create.id}/apply`, {})
    expect(applied.status, JSON.stringify(applied.json)).toBe(200)
    expect(applied.json.data.proposal).toMatchObject({ id: create.id, status: 'applied' })
    const file = join(directory, 'knowledge', 'testing', 'README.md')
    expect(readFileSync(file, 'utf8')).toContain(`_via ${create.id} · manual`)
    expect((await post(server, `/knowledge/proposals/${create.id}/apply`, {})).status).toBe(409)
    expect((await post(server, `/knowledge/proposals/${create.id}/reject`, {})).status).toBe(409)

    const refused = await post(server, `/knowledge/proposals/${revise.id}/apply`, {})
    expect(refused.status).toBe(422)
    expect(refused.json.error.message).toMatch(/does not exist/)
    expect(existsSync(join(directory, 'knowledge', 'missing'))).toBe(false)

    const rejected = await post(server, `/knowledge/proposals/${rejectMe.id}/reject`, { reason: 'Too vague.' })
    expect(rejected.json.data.proposal.status).toBe('rejected')
    expect(existsSync(join(directory, 'knowledge', 'style'))).toBe(false)
    expect(new KnowledgeProposalStore(directory).get(rejectMe.id)?.rejected_reason).toBe('Too vague.')
    expect((await post(server, '/knowledge/proposals/kp-999/apply', {})).status).toBe(404)
    expect((await post(server, `/knowledge/proposals/${revise.id}/apply`, { force: true })).status).toBe(422)
    expect((await get(server, '/knowledge')).json.data.proposals.counts).toMatchObject({ pending: 1, applied: 1, rejected: 1 })
  })

  it('F5: an apply racing a reject from another process ends consistent', async () => {
    const { server, directory } = await start()
    const store = new KnowledgeProposalStore(directory)
    const ids = Array.from({ length: 10 }, (_, index) => store.add({
      repo: alpha, target: `race-${index}`, action: 'create', source_type: 'manual', title: `Race ${index}`, rationale: '', proposed_content: `# Race ${index}\n`,
    }).id)
    const reviewer = fileURLToPath(new URL('../test/fixtures/knowledge-reviewer.mjs', import.meta.url))
    const other = new Promise<{ rejected: string[] }>((resolve, reject) => {
      const child = spawn(process.execPath, [reviewer, directory, ...[...ids].reverse()], { windowsHide: true })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)))
    })
    const applied: string[] = []
    for (const id of ids) {
      const reply = await post(server, `/knowledge/proposals/${id}/apply`, {})
      if (reply.status === 200) applied.push(id)
      else expect(reply.status, JSON.stringify(reply.json)).toBe(409)
    }
    const { rejected } = await other
    expect([...applied, ...rejected].sort()).toEqual([...ids].sort())
    const final = new KnowledgeProposalStore(directory)
    ids.forEach((id, index) => {
      const status = final.get(id)!.status
      expect(status, id).toBe(applied.includes(id) ? 'applied' : 'rejected')
      // The F5 failure mode: a rejected proposal whose knowledge file was written anyway.
      expect(existsSync(join(directory, 'knowledge', `race-${index}`, 'README.md')), id).toBe(status === 'applied')
    })
  }, 60_000)
})

