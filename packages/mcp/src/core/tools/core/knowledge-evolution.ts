import { applyKnowledgeProposal, proposalSourceLabel, rejectKnowledgeProposal, rollbackKnowledgeProposal } from 'contribbot-core/knowledge/review'
import { validatePathSegment } from '../../utils/config.js'
import { resolveRepo } from '../../utils/resolve-repo.js'
import { projectDirectory, repositoryDisplay, type RepositoryInput, type RepositoryRef } from 'contribbot-core/repository/ref'
import { markdownTable, truncate } from '../../utils/format.js'
import {
  KNOWLEDGE_PROPOSAL_ACTIONS,
  KNOWLEDGE_PROPOSAL_STATUSES,
  KNOWLEDGE_SOURCE_TYPES,
  validateEnum,
  type KnowledgeProposalAction,
  type KnowledgeProposalStatus,
  type KnowledgeSourceType,
} from '../../enums.js'
import { KnowledgeProposalStore, type KnowledgeProposal } from 'contribbot-core/knowledge/proposals'
import { RepoConfig } from '../../storage/repo-config.js'
import { assertKnowledgeProject } from './knowledge.js'

function storeFor(repository: RepositoryRef): KnowledgeProposalStore {
  return new KnowledgeProposalStore(projectDirectory(repository))
}

const sourceLabel = proposalSourceLabel

export async function knowledgeProposeUpdate(args: {
  repo?: RepositoryInput
  target: string
  action: string
  source_type: string
  source_ref?: string
  title: string
  rationale: string
  proposed_content: string
}): Promise<string> {
  const { repository } = await resolveRepo(args.repo)
  assertKnowledgeProject(repository)
  const target = validatePathSegment(args.target)
  const action = validateEnum<KnowledgeProposalAction>(KNOWLEDGE_PROPOSAL_ACTIONS, args.action, 'action')
  const sourceType = validateEnum<KnowledgeSourceType>(KNOWLEDGE_SOURCE_TYPES, args.source_type, 'source_type')

  if (!args.title?.trim()) throw new Error('title is required.')
  if (!args.proposed_content?.trim()) throw new Error('proposed_content is required.')

  const store = storeFor(repository)
  const input = {
    repo: repository,
    target,
    action,
    source_type: sourceType,
    source_ref: args.source_ref ?? null,
    title: args.title.trim(),
    rationale: args.rationale?.trim() ?? '',
    proposed_content: args.proposed_content,
  }
  const { proposal, created } = sourceType === 'patrol'
    ? store.addOrRefresh(input)
    : { proposal: store.add(input), created: true }

  return [
    `## Knowledge proposal ${created ? 'created' : 'refreshed'} — \`${proposal.id}\``,
    '',
    markdownTable(['Field', 'Value', 'Remark'], [
      ['Repo', repositoryDisplay(repository), 'Managed project'],
      ['Target', `\`${proposal.target}\``, 'Proposed knowledge entry'],
      ['Action', proposal.action, 'Requested change'],
      ['Source', sourceLabel(proposal), 'Proposal provenance'],
      ['Title', proposal.title, 'Proposal summary'],
      ['Status', 'pending', 'Awaiting review'],
      ['Evidence', `${proposal.evidence_count ?? 1} observation(s)`, 'Recorded observations'],
    ]),
    '',
    proposal.rationale ? `**Rationale**: ${proposal.rationale}` : '_No rationale provided._',
    '',
    '### Proposed Content',
    '',
    '```markdown',
    proposal.proposed_content,
    '```',
    '',
    `> This is a **proposal**, not knowledge yet. Review with \`knowledge_proposals\`, then`,
    `> \`knowledge_apply_update\` (apply \`${proposal.id}\`) or \`knowledge_reject_update\` to discard.`,
  ].join('\n')
}

export async function knowledgeProposals(repo?: RepositoryInput, status?: string): Promise<string> {
  const { repository } = await resolveRepo(repo)
  assertKnowledgeProject(repository)
  const statusFilter = status
    ? validateEnum<KnowledgeProposalStatus>(KNOWLEDGE_PROPOSAL_STATUSES, status, 'status')
    : undefined

  const store = storeFor(repository)
  const proposals = store.listByStatus(statusFilter)

  const heading = `## Knowledge proposals — ${repositoryDisplay(repository)}${statusFilter ? ` (${statusFilter})` : ''}`
  if (proposals.length === 0) {
    return `${heading}\n\n_No proposals${statusFilter ? ` with status ${statusFilter}` : ''}. Use \`knowledge_propose_update\` to create one._`
  }

  const statusEmoji = (s: KnowledgeProposalStatus) =>
    s === 'pending' ? '🟡 pending' : s === 'applied' ? '🟢 applied' : s === 'rolled_back' ? '↩️ rolled back' : '🔴 rejected'

  const note = (p: KnowledgeProposal): string => {
    if (p.status === 'applied') return `applied ${p.applied_at}`
    if (p.status === 'rolled_back') return `rolled back ${p.rolled_back_at}`
    if (p.status === 'rejected') return p.rejected_reason ? `rejected: ${truncate(p.rejected_reason, 40)}` : `rejected ${p.rejected_at}`
    return `created ${p.created_at}`
  }

  const rows = proposals.map(p => [
    p.id,
    statusEmoji(p.status),
    p.action,
    `\`${p.target}\``,
    sourceLabel(p),
    truncate(p.title, 50),
    `${note(p)} · evidence ${p.evidence_count ?? 1}`,
  ])

  return [
    `${heading} (${proposals.length})`,
    '',
    markdownTable(['ID', 'Status', 'Action', 'Target', 'Source', 'Title', 'Note'], rows),
    '',
    `> Apply a pending proposal: \`knowledge_apply_update\` with its ID. Discard: \`knowledge_reject_update\`.`,
  ].join('\n')
}

/** Apply rules and the single lock around them live in contribbot-core (package boundary F5). */
export async function knowledgeApplyUpdate(repo: RepositoryInput | undefined, proposalId: string): Promise<string> {
  const { repository } = await resolveRepo(repo)
  assertKnowledgeProject(repository)
  const { proposal, path, applied_at: appliedAt } = applyKnowledgeProposal(projectDirectory(repository), proposalId)

  return [
    `## Knowledge proposal applied — \`${proposal.id}\``,
    '',
    markdownTable(['Field', 'Value', 'Remark'], [
      ['Action', proposal.action, 'Applied change'],
      ['Target', `\`${proposal.target}\``, 'Canonical knowledge entry'],
      ['Path', `\`${path}\``, 'Canonical file'],
      ['Resource', `Use the Knowledge resource for ${repositoryDisplay(repository)}`, 'Read-only access'],
      ['Applied', appliedAt, 'Date applied'],
    ]),
    '',
    `Provenance footer recorded in the knowledge entry.`,
  ].join('\n')
}

export async function knowledgeRollbackUpdate(repo: RepositoryInput | undefined, proposalId: string): Promise<string> {
  const { repository } = await resolveRepo(repo)
  assertKnowledgeProject(repository)
  const { proposal, restored } = rollbackKnowledgeProposal(projectDirectory(repository), proposalId)
  return [
    `## Knowledge proposal rolled back — \`${proposal.id}\``, '',
    '| Field | Value |', '| --- | --- |',
    `| Target | \`${proposal.target}\` |`,
    `| Restored | ${restored ? 'previous canonical content' : 'knowledge entry removed'} |`,
    `| Status | rolled_back |`, '',
    'The apply operation was reversed using its stored pre-apply snapshot.',
  ].join('\n')
}

export async function knowledgeRejectUpdate(repo: RepositoryInput | undefined, proposalId: string, reason?: string): Promise<string> {
  const { repository } = await resolveRepo(repo)
  assertKnowledgeProject(repository)
  const proposal = rejectKnowledgeProposal(projectDirectory(repository), proposalId, reason)

  return [
    `## Knowledge proposal rejected — \`${proposal.id}\``,
    '',
    `| Field | Value |`,
    `| --- | --- |`,
    `| Target | \`${proposal.target}\` |`,
    `| Title | ${proposal.title} |`,
    reason ? `| Reason | ${reason} |` : `| Reason | _none_ |`,
    '',
    `Canonical knowledge was **not** modified.`,
  ].join('\n')
}

/**
 * Count pending knowledge proposals for a repo. Used by project_dashboard.
 */
export function countPendingProposals(repository: RepositoryRef): number {
  if (!new RepoConfig(projectDirectory(repository)).load()) return 0
  return storeFor(repository).countPending()
}
