import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { ConflictError, NotFoundError } from '../storage/errors.js'
import { safeWriteFileSync } from '../storage/files.js'
import { todayDate } from '../storage/local-date.js'
import { assertNoSymlinks } from '../storage/paths.js'
import { withTodoLock } from '../todo/lock.js'
import { knowledgeEntryPath } from './entries.js'
import { KnowledgeProposalStore, type KnowledgeProposal } from './proposals.js'

/**
 * Reviewing knowledge proposals: apply, reject, roll back. Shared by the MCP tools and the local
 * app API (B2). Each runs entirely under the project lock (package boundary F5): checking that the
 * proposal is still pending, writing the knowledge file and recording the new status happen as one
 * step, so a reject from another client cannot land between the file write and the status change.
 */

export const PROVENANCE_MARKER = '<!-- contribbot:provenance -->'

export function proposalSourceLabel(proposal: KnowledgeProposal): string {
  if (!proposal.source_ref) return proposal.source_type
  return `${proposal.source_type}#${proposal.source_ref.replace(/^#/, '')}`
}

/** Appends (or refreshes) the provenance footer; an earlier footer is stripped so footers never stack. */
function withProvenance(content: string, proposal: KnowledgeProposal, appliedAt: string): string {
  const markerIdx = content.indexOf(PROVENANCE_MARKER)
  const body = (markerIdx >= 0 ? content.slice(0, markerIdx) : content).replace(/\s+$/, '')
  return `${body}\n\n${PROVENANCE_MARKER}\n---\n_via ${proposal.id} · ${proposalSourceLabel(proposal)} · ${appliedAt}_\n`
}

function writeKnowledge(path: string, content: string): void {
  assertNoSymlinks(path)
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true })
  assertNoSymlinks(path)
  assertNoSymlinks(`${path}.tmp`)
  safeWriteFileSync(path, content)
}

function proposalIn(store: KnowledgeProposalStore, id: string, expected: KnowledgeProposal['status'], verb: string): KnowledgeProposal {
  const proposal = store.get(id)
  if (!proposal) throw new NotFoundError(`Proposal "${id}" not found. Use \`knowledge_proposals\` to list them.`)
  if (proposal.status !== expected) {
    throw new ConflictError(expected === 'pending'
      ? `Proposal "${id}" is already ${proposal.status}, cannot ${verb}.`
      : `Proposal "${id}" is ${proposal.status}, only applied proposals can be rolled back.`)
  }
  return proposal
}

export interface AppliedProposal {
  proposal: KnowledgeProposal
  path: string
  applied_at: string
}

export function applyKnowledgeProposal(directory: string, id: string): AppliedProposal {
  return withTodoLock(directory, () => {
    const store = new KnowledgeProposalStore(directory)
    const proposal = proposalIn(store, id, 'pending', 'apply')
    const path = knowledgeEntryPath(directory, proposal.target)
    assertNoSymlinks(path)
    const exists = existsSync(path)
    const previous = exists ? readFileSync(path, 'utf-8') : null
    const appliedAt = todayDate()
    let content: string
    switch (proposal.action) {
      case 'create':
        if (exists) throw new Error(`Knowledge "${proposal.target}" already exists. Use action "revise" or "append" instead of "create".`)
        content = withProvenance(proposal.proposed_content, proposal, appliedAt)
        break
      case 'append': {
        if (previous === null) throw new Error(`Knowledge "${proposal.target}" does not exist. Use action "create" first.`)
        const markerIdx = previous.indexOf(PROVENANCE_MARKER)
        const base = (markerIdx >= 0 ? previous.slice(0, markerIdx) : previous).replace(/\s+$/, '')
        content = withProvenance(`${base}\n\n${proposal.proposed_content}`, proposal, appliedAt)
        break
      }
      case 'revise':
        if (!exists) throw new Error(`Knowledge "${proposal.target}" does not exist. Use action "create" first.`)
        content = withProvenance(proposal.proposed_content, proposal, appliedAt)
        break
      default:
        throw new Error(`Unknown action: ${String(proposal.action)}`)
    }
    writeKnowledge(path, content)
    try {
      return { proposal: store.markApplied(id, { existed: exists, content: previous }), path, applied_at: appliedAt }
    }
    catch (error) {
      // The status could not be recorded: put the knowledge file back so the two never disagree.
      if (previous === null) rmSync(path, { force: true })
      else writeKnowledge(path, previous)
      throw error
    }
  })
}

export function rejectKnowledgeProposal(directory: string, id: string, reason?: string): KnowledgeProposal {
  return withTodoLock(directory, () => {
    const store = new KnowledgeProposalStore(directory)
    proposalIn(store, id, 'pending', 'reject')
    return store.markRejected(id, reason)
  })
}

export function rollbackKnowledgeProposal(directory: string, id: string): { proposal: KnowledgeProposal, restored: boolean } {
  return withTodoLock(directory, () => {
    const store = new KnowledgeProposalStore(directory)
    const proposal = proposalIn(store, id, 'applied', 'roll back')
    const path = knowledgeEntryPath(directory, proposal.target)
    assertNoSymlinks(path)
    const current = existsSync(path) ? readFileSync(path, 'utf-8') : null
    if (proposal.previous_existed) {
      if (proposal.previous_content === null || proposal.previous_content === undefined) {
        throw new Error(`Proposal "${id}" has no rollback snapshot.`)
      }
      writeKnowledge(path, proposal.previous_content)
    }
    else if (current !== null) rmSync(path)
    try {
      return { proposal: store.markRolledBack(id), restored: Boolean(proposal.previous_existed) }
    }
    catch (error) {
      if (current === null) rmSync(path, { force: true })
      else writeKnowledge(path, current)
      throw error
    }
  })
}
