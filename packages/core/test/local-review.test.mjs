import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyKnowledgeProposal, PROVENANCE_MARKER, rejectKnowledgeProposal, rollbackKnowledgeProposal } from '../dist/knowledge/review.js'
import { KnowledgeProposalStore } from '../dist/knowledge/proposals.js'
import { repositoryDigest } from '../dist/repository/ref.js'
import { ConflictError, NotFoundError } from '../dist/storage/errors.js'
import { UpstreamStore } from '../dist/upstream/store.js'

// Local reviews (local app API B2, package boundary F5): knowledge proposal review and the
// daily-commit skip are core rules shared by the MCP tools and the app API. Network-free.

const repo = { platform: 'github', instance: 'https://github.com', path: 'owner/repo' }

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'core-local-review-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function propose(dir, input) {
  return new KnowledgeProposalStore(dir).add({
    repo, source_type: 'manual', title: 'T', rationale: 'R', ...input,
  })
}

test('apply writes the entry with one provenance footer; reject and rollback check the status', (t) => {
  const dir = directory(t)
  const created = propose(dir, { target: 'testing', action: 'create', proposed_content: 'First\n' })
  const appended = propose(dir, { target: 'testing', action: 'append', proposed_content: 'Second\n' })
  const rejected = propose(dir, { target: 'other', action: 'create', proposed_content: 'No\n' })

  const first = applyKnowledgeProposal(dir, created.id)
  assert.equal(first.proposal.status, 'applied')
  assert.match(readFileSync(first.path, 'utf8'), new RegExp(`^First\\n\\n${PROVENANCE_MARKER}\\n---\\n_via ${created.id} · manual · `))
  assert.throws(() => applyKnowledgeProposal(dir, created.id), ConflictError)

  const second = applyKnowledgeProposal(dir, appended.id)
  const text = readFileSync(second.path, 'utf8')
  assert.equal(text.split(PROVENANCE_MARKER).length, 2)
  assert.match(text, /^First\n\nSecond\n\n/)

  assert.equal(rejectKnowledgeProposal(dir, rejected.id, 'Duplicate').rejected_reason, 'Duplicate')
  assert.throws(() => applyKnowledgeProposal(dir, rejected.id), ConflictError)
  assert.throws(() => rejectKnowledgeProposal(dir, 'kp-99'), NotFoundError)
  assert.throws(() => rollbackKnowledgeProposal(dir, rejected.id), ConflictError)

  assert.equal(rollbackKnowledgeProposal(dir, appended.id).restored, true)
  assert.equal(readFileSync(second.path, 'utf8'), readFileSync(first.path, 'utf8'))
  assert.match(readFileSync(first.path, 'utf8'), /^First\n/)
  assert.equal(rollbackKnowledgeProposal(dir, created.id).restored, false)
  assert.equal(existsSync(first.path), false)
})

test('apply leaves the knowledge file untouched when the proposal is no longer pending or the target conflicts', (t) => {
  const dir = directory(t)
  const proposal = propose(dir, { target: 'taken', action: 'create', proposed_content: 'New\n' })
  const path = join(dir, 'knowledge', 'taken', 'README.md')
  mkdirSync(join(dir, 'knowledge', 'taken'), { recursive: true })
  writeFileSync(path, 'Existing\n')
  assert.throws(() => applyKnowledgeProposal(dir, proposal.id), /already exists/)
  assert.equal(readFileSync(path, 'utf8'), 'Existing\n')
  assert.equal(new KnowledgeProposalStore(dir).get(proposal.id).status, 'pending')
})

test('decideDailyCommit skips once, repeats harmlessly and refuses a stale view', (t) => {
  const dir = directory(t)
  const store = new UpstreamStore(dir)
  const sha = 'a'.repeat(40)
  store.addDailyCommits(repo, [{ sha, message: 'feat: x', type: 'feat', date: '2026-12-01' }])
  const source = repositoryDigest(repo)

  assert.throws(() => store.decideDailyCommit(source, 'b'.repeat(40), 'skip', null), NotFoundError)
  assert.throws(() => store.decideDailyCommit('0'.repeat(64), sha, 'skip', null), NotFoundError)
  assert.throws(() => store.decideDailyCommit(source, sha, 'skip', 'todo'), ConflictError)

  const decided = store.decideDailyCommit(source, sha, 'skip', null)
  assert.deepEqual([decided.changed, decided.commit.action, decided.source.path], [true, 'skip', 'owner/repo'])
  assert.equal(new UpstreamStore(dir).decideDailyCommit(source, sha, 'skip', null).changed, false)
  assert.equal(new UpstreamStore(dir).getDailyStats(repo).pending, 0)
  assert.throws(() => store.decideDailyCommit(source, sha, 'todo', null), /is skip, not undecided/)
})
