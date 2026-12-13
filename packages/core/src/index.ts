export const PACKAGE_BOUNDARY = Object.freeze({
  package: 'contribbot-core',
  scope: 'domain-contracts' as const,
})

export type {
  TodoConfirmedPlanReadModel,
  TodoExecutionReadModel,
  TodoLifecycleStatus,
  TodoReadModel,
  TodoReadPort,
} from './todo/read-port.js'
export type { SynchronousTransactionPort } from './consult/transaction-port.js'
export type { ProcessHandle as CoreProcessHandle, ProcessMachine, ProcessObservation, ProcessObserverPort } from './consult/process-observer-port.js'
export {
  categorySchema,
  authorizationSchema,
  BINDING_VERSION,
  bindingSchema,
  databaseSchema,
  decisionSchema,
  digest,
  digestSchema,
  discussionSchema,
  grantSchema,
  grantSpecSchema,
  idSchema,
  manifestEntrySchema,
  materialSchema,
  MAX_PACKET_BYTES,
  packetInputSchema,
  packetSchema,
  processSchema,
  purposeSchema,
  reconcileInputSchema,
  reconciliationReportSchema,
  reconciliationSchema,
  releaseObservationSchema,
  resultSchema,
  scopeSchema,
  synthesisSchema,
  textSchema,
  todoSnapshotSchema,
  turnSchema,
  occupiesLocal,
} from './consult/contracts.js'
export type {
  Authorization,
  Binding,
  Database,
  Decision,
  Discussion,
  Grant,
  GrantSpec,
  Packet,
  PacketInput,
  ReconcileInput,
  Scope,
  TodoSnapshot,
  Turn,
  TurnResult,
} from './consult/contracts.js'
export { assertNoCredentials, buildPacket, denySensitivePath, normalizedPath, scopeAllows, workspaceFile } from './consult/packet.js'
export type { HistoryItem } from './consult/packet.js'
export { MAX_RECORD_BYTES, consultDirectory, readBounded, writeRecord } from './consult/files.js'
export { ConsultStore } from './consult/store.js'
export type { ConsultStorePorts, ReserveInput } from './consult/store.js'
export { failedResult, recoverConsultTurn } from './consult/receipts.js'
export { createConsultStore } from './consult/composition.js'
export type { CoreConsultStoreDependencies } from './consult/composition.js'
export { withTodoLock } from './todo/lock.js'
// Local stores moved here from the MCP package (package boundary K1). Writes share the project lock.
export { safeWriteFileSync } from './storage/files.js'
export { todayDate } from './storage/local-date.js'
export { validatePathSegment } from './storage/paths.js'
export * from './upstream/enums.js'
export { UpstreamStore } from './upstream/store.js'
export type { DailyCommit, UpstreamItem, UpstreamVersion } from './upstream/store.js'
export { SyncReportStore } from './upstream/sync-reports.js'
export type { SyncReport } from './upstream/sync-reports.js'
export { PatrolStore } from './patrol/store.js'
export type { LatestPatrolRun, PatrolRunInput, PatrolRunPaths, StoredPatrolRun } from './patrol/store.js'
export * from './knowledge/enums.js'
export { KnowledgeProposalStore } from './knowledge/proposals.js'
export type { KnowledgeProposal, ProposalInput } from './knowledge/proposals.js'
export { createFileTodoReadPort, readTodoModel } from './todo/file-read.js'
export {
  CAPABILITY_NAMES, CAPABILITY_VALUES, DEFAULT_DENY_READ, PROFILE_ID, PROVIDER_ROLES, ROLE_REQUIREMENTS,
  ProvidersConfigMissingError, capabilitySchema, checkRole, expandHome, parseProvidersConfig, profileIdSchema,
  providerAdapterSchema, providersConfigPath, providersConfigSchema, readProvidersConfig, selectProfile,
} from './provider/config.js'
export type {
  CapabilityEvidenceItem, CapabilityName, ProviderProfile, ProviderRole, ProvidersConfig, RoleCheck, SandboxConfig,
} from './provider/config.js'
