export const KnowledgeProposalStatus = { Pending: 'pending', Applied: 'applied', Rejected: 'rejected', RolledBack: 'rolled_back' } as const
export type KnowledgeProposalStatus = typeof KnowledgeProposalStatus[keyof typeof KnowledgeProposalStatus]
export const KNOWLEDGE_PROPOSAL_STATUSES = Object.values(KnowledgeProposalStatus) as [KnowledgeProposalStatus, ...KnowledgeProposalStatus[]]

export const KnowledgeProposalAction = { Create: 'create', Append: 'append', Revise: 'revise' } as const
export type KnowledgeProposalAction = typeof KnowledgeProposalAction[keyof typeof KnowledgeProposalAction]
export const KNOWLEDGE_PROPOSAL_ACTIONS = Object.values(KnowledgeProposalAction) as [KnowledgeProposalAction, ...KnowledgeProposalAction[]]

export const KnowledgeSourceType = { Todo: 'todo', Issue: 'issue', Pr: 'pr', Review: 'review', Debug: 'debug', DailySync: 'daily-sync', Patrol: 'patrol', Manual: 'manual' } as const
export type KnowledgeSourceType = typeof KnowledgeSourceType[keyof typeof KnowledgeSourceType]
export const KNOWLEDGE_SOURCE_TYPES = Object.values(KnowledgeSourceType) as [KnowledgeSourceType, ...KnowledgeSourceType[]]
