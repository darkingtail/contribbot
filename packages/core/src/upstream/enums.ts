export const UpstreamItemStatus = { Active: 'active', PrSubmitted: 'pr_submitted', Done: 'done' } as const
export type UpstreamItemStatus = typeof UpstreamItemStatus[keyof typeof UpstreamItemStatus]
export const UPSTREAM_ITEM_STATUSES = Object.values(UpstreamItemStatus) as [UpstreamItemStatus, ...UpstreamItemStatus[]]

export const UpstreamVersionStatus = { Active: 'active', Done: 'done' } as const
export type UpstreamVersionStatus = typeof UpstreamVersionStatus[keyof typeof UpstreamVersionStatus]

export const DailyCommitAction = { Skip: 'skip', Todo: 'todo', Issue: 'issue', Pr: 'pr', Synced: 'synced' } as const
export type DailyCommitAction = typeof DailyCommitAction[keyof typeof DailyCommitAction]
export const DAILY_COMMIT_ACTIONS = Object.values(DailyCommitAction) as [DailyCommitAction, ...DailyCommitAction[]]
