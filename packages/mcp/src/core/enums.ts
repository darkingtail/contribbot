export const ProjectStatus = { Active: 'active', Archived: 'archived' } as const
export type ProjectStatus = typeof ProjectStatus[keyof typeof ProjectStatus]
export const PROJECT_STATUSES = Object.values(ProjectStatus) as [ProjectStatus, ...ProjectStatus[]]

export * from 'contribbot-core/todo/enums'

// Upstream and knowledge enums moved to contribbot-core with their stores (package boundary K1).
export {
  DAILY_COMMIT_ACTIONS, DailyCommitAction, UPSTREAM_ITEM_STATUSES, UpstreamItemStatus, UpstreamVersionStatus,
  KNOWLEDGE_PROPOSAL_ACTIONS, KNOWLEDGE_PROPOSAL_STATUSES, KNOWLEDGE_SOURCE_TYPES,
  KnowledgeProposalAction, KnowledgeProposalStatus, KnowledgeSourceType,
} from 'contribbot-core'

export const RepoRole = { Admin: 'admin', Maintain: 'maintain', Write: 'write', Triage: 'triage', Read: 'read' } as const
export type RepoRole = typeof RepoRole[keyof typeof RepoRole]

export const PRType = { Feat: 'feat', Fix: 'fix', Other: 'other' } as const
export type PRType = typeof PRType[keyof typeof PRType]

export function validateEnum<T extends string>(values: readonly T[], value: string, label: string): T {
  if (!(values as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${label}: "${value}". Expected one of: ${values.join(', ')}`)
  }
  return value as T
}
