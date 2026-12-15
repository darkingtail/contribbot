export { ACP_PROTOCOL_VERSION, acpInitialize, refusePermission, runAcpTurn } from './acp/client.js'
export type { AcpAgentInfo, AcpTurnOptions } from './acp/client.js'
export {
  ROLE_MODES, SYSTEM_ENV, executableDigest, inspectProfile, nativeAdapter, prepareProfileRun, profileDisclosure, profileEnvironment,
  profilePolicy, profileStateDirectory, sessionModes, verifyProfileBinding,
} from './profile.js'
export type {
  CapabilityEvidence, OutputHandling, PreparedProviderRun, ProfileContext, ProfileInspection, ProfileSpec, ProviderBindingDescriptor,
  ProviderPreparation, ProviderRole,
} from './profile.js'
export { nativeBindings, providerRequiredFlags } from './providers.js'
export type { NativeAdapter, ProviderBindingInput, ProviderProtocolBinding } from './providers.js'
export { describeProcess, describeProcessAsync, localMachine, observeProcess } from './process.js'
export type { ProcessHandle, ProcessMachine, ProcessObservation } from './process.js'
export { probeSandboxWrites } from './sandbox/probe.js'
export type { ProbeMode, WriteProbe } from './sandbox/probe.js'
export { assertSandboxAvailable, policyDigest, sandboxedLaunch, shortTempRoot, srtSettings } from './sandbox/srt.js'
export type { SandboxedLaunch, SandboxPolicy, SandboxSpec } from './sandbox/srt.js'
export { MAX_OUTPUT_BYTES, pipeTransport, redactOutput } from './transport.js'
export type {
  AgentEvent,
  LaunchPlan,
  RuntimeOutcome,
  RuntimeProtocolBinding,
  SessionTransport,
  TurnControl,
} from './transport.js'

export const PACKAGE_BOUNDARY = Object.freeze({
  package: 'contribbot-agent-runtime',
  scope: 'provider-process-transport' as const,
})
