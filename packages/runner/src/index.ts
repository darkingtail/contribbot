export const PACKAGE_BOUNDARY = Object.freeze({
  package: 'contribbot-runner',
  scope: 'wiring-only' as const,
})

export { defaultConsultRunnerDependencies, recoverConsultTurn, runConsultTurn } from './consult.js'
export { defaultConsultRuntime, profileConsultRuntime } from './runtime.js'
export { RoleUnsatisfiedError, inspectForRole, prepareForRole, providerSelection, verifyForRole } from './providers.js'
export { launchConsultWorker } from './supervisor.js'
export { ExecUsageError, compileOutputSchema, executeForRole, parseStructuredReply, workerDirectory } from './provider-exec.js'
export type { ExecOptions, ExecOutcome, ExecResult } from './provider-exec.js'
export type {
  ConsultPreparation, ConsultRunnerDependencies, ConsultRuntimeHooks, ConsultTurnRuntime, PreparedConsultInvocation,
} from './orchestration.js'
