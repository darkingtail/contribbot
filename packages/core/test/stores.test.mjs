// Package boundary K1 (docs/plans/2026-12-06-package-boundary-design.md §3.3): the upstream,
// patrol, knowledge-proposal and sync-report stores live in core, so the local app API can
// read them without the MCP package, and their writes share the cross-process project lock.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dist = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../dist/index.js')).href
const core = await import(dist)
const repository = { platform: 'github', instance: 'https://github.com', path: 'owner/upstream' }

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'contribbot-core-stores-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('core reads upstream, patrol and knowledge proposals written by another store instance', (t) => {
  const project = temporary(t)
  const upstream = new core.UpstreamStore(project)
  upstream.addVersion(repository, 'v1.0.0', [{ title: 'Port feature', type: 'feature' }])
  upstream.addDailyCommits(repository, [{ sha: 'a1', message: 'feat: one', type: 'feat', date: '2026-12-01' }])
  upstream.updateVersionItem(repository, 'v1.0.0', 0, { status: core.UpstreamItemStatus.PrSubmitted, pr: 7 })

  const reader = new core.UpstreamStore(project)
  assert.deepEqual(reader.listRepos(), [repository])
  assert.equal(reader.listVersions(repository)[0].items[0].status, 'pr_submitted')
  assert.deepEqual(reader.getDailyStats(repository), { total: 1, pending: 1, processed: 0, oldest: '2026-12-01' })

  const proposals = new core.KnowledgeProposalStore(project)
  proposals.add({ repo: repository, target: 'notes.md', action: 'create', source_type: 'patrol', title: 'T', rationale: 'R', proposed_content: 'C' })
  assert.equal(new core.KnowledgeProposalStore(project).countPending(), 1)

  const patrol = new core.PatrolStore(project)
  assert.deepEqual(patrol.readLatest(), { runId: null, status: 'not_run', report: '', recordedAt: null })
  patrol.writeRun({ runId: 'run-1', report: '# Report', snapshot: {}, analysis: {}, trace: [], run: { status: 'completed' }, actions: [] })
  const latest = new core.PatrolStore(project).readLatest()
  assert.equal(latest.runId, 'run-1')
  assert.equal(latest.status, 'completed')
  assert.equal(latest.report, '# Report')
  assert.ok(Number.isFinite(Date.parse(latest.recordedAt)))
})

test('patrol latest pointer: legacy report, unsafe run ID and missing report', (t) => {
  const project = temporary(t)
  const patrolDir = join(project, 'patrol')
  mkdirSync(patrolDir, { recursive: true })
  writeFileSync(join(patrolDir, 'latest.md'), 'old report')
  assert.deepEqual(new core.PatrolStore(project).readLatest(), { runId: null, status: 'unknown', report: 'old report', recordedAt: null })

  writeFileSync(join(patrolDir, 'latest.json'), JSON.stringify({ run_id: '../escape' }))
  assert.throws(() => new core.PatrolStore(project).readLatest(), /Invalid patrol latest\.json/)

  writeFileSync(join(patrolDir, 'latest.json'), JSON.stringify({ run_id: 'gone' }))
  assert.throws(() => new core.PatrolStore(project).readLatest(), /Patrol report missing for run gone/)
})

test('updates of entries that were never recorded do not create the project directory', (t) => {
  const project = join(temporary(t), 'absent')
  const upstream = new core.UpstreamStore(project)
  upstream.updateDailyCommit(repository, 'a1', { action: 'skip' })
  upstream.updateVersionItem(repository, 'v1', 0, { status: 'done' })
  assert.equal(upstream.updateDailyCommitBatch(repository, [{ sha: 'a1', fields: { action: 'skip' } }]), 0)
  assert.equal(upstream.markDailyAsSynced(repository, '2026-12-31'), 0)
  assert.deepEqual(upstream.compactDaily(repository, { keep: 0 }), { removed: 0, remaining: 0 })
  assert.throws(() => new core.KnowledgeProposalStore(project).markRejected('kp-1'), /Proposal "kp-1" not found/)
  assert.equal(existsSync(project), false)
})

// Each child appends its own records in many separate read-modify-write calls. Without the
// shared lock, concurrent writers lose each other's updates or collide on `<file>.tmp`.
function writer(project, worker, count) {
  const script = `
    const core = await import(${JSON.stringify(dist)})
    const [project, worker, count] = process.argv.slice(1)
    const repository = ${JSON.stringify(repository)}
    const upstream = new core.UpstreamStore(project)
    const proposals = new core.KnowledgeProposalStore(project)
    for (let i = 0; i < Number(count); i++) {
      upstream.addDailyCommits(repository, [{ sha: worker + '-' + i, message: 'm', type: 'feat', date: '2026-12-01' }])
      proposals.add({ repo: repository, target: 't.md', action: 'create', source_type: 'manual', title: worker + '-' + i, rationale: 'r', proposed_content: 'c' })
    }
  `
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, project, worker, String(count)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolvePromise() : reject(new Error(`writer ${worker} exited ${code}: ${stderr}`)))
  })
}

test('concurrent processes never lose upstream commits or reuse a proposal id', async (t) => {
  const project = temporary(t)
  const workers = 4
  const count = 15
  await Promise.all(Array.from({ length: workers }, (_, worker) => writer(project, `w${worker}`, count)))

  const commits = new core.UpstreamStore(project).getDaily(repository).commits.map(commit => commit.sha)
  assert.equal(new Set(commits).size, workers * count)
  const ids = new core.KnowledgeProposalStore(project).list().map(proposal => proposal.id)
  assert.equal(ids.length, workers * count)
  assert.equal(new Set(ids).size, workers * count)
  assert.deepEqual(readdirSync(project).filter(name => name.endsWith('.tmp')), [])
})
