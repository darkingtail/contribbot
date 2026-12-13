import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ProviderBindingDescriptor } from 'contribbot-agent-runtime'
import type {
  ConsultRuntimeHooks,
  ConsultTurnRuntime,
  PreparedConsultInvocation,
} from './orchestration.js'
import type { Binding, TurnResult } from 'contribbot-core'
import { failedResult } from 'contribbot-core'
import { prepareForRole, verifyForRole } from './providers.js'

/**
 * Consult turns run the advisor role of the configured profile, sandboxed. Domain preparations and
 * receipts are mapped here; Provider mechanics belong to Runtime.
 */
export function profileConsultRuntime(options: { dataRoot?: string } = {}): ConsultTurnRuntime {
  return {
    async verifyBinding(binding: Binding) {
      await verifyForRole(binding as ProviderBindingDescriptor, 'advisor', options)
    },

    async prepare(binding: Binding): Promise<PreparedConsultInvocation> {
      const invocation = await prepareForRole(binding as ProviderBindingDescriptor, 'advisor', options)
      const preparations = invocation.preparations.map(item => ({
        scratch_directory: item.directory, probe: item.capability, cleanup: item.cleanup,
      }))
      if (invocation.status === 'blocked') {
        return { status: 'blocked', preparations, result: failedResult(invocation.reason) }
      }
      return {
        status: 'ready',
        preparations,
        async run(prompt: string, hooks: ConsultRuntimeHooks): Promise<TurnResult> {
          return invocation.run(prompt, {
            dispatch: start => hooks.dispatch(start) as ChildProcessWithoutNullStreams,
            onProcess: hooks.onProcess,
            shouldTerminate: hooks.shouldTerminate,
          })
        },
      }
    },
  }
}

export const defaultConsultRuntime: ConsultTurnRuntime = profileConsultRuntime()
