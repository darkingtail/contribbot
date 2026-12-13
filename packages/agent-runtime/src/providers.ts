import type { RuntimeOutcome } from './transport.js'

/** Native one-shot adapters: the P1 control group, removed in P2 when every profile uses ACP. */
export type NativeAdapter = 'claude' | 'codex'

export interface ProviderBindingInput {
  model: string | null
}

export interface ProviderProtocolBinding {
  adapter: NativeAdapter
  protocol: 'native-oneshot'
  argv(binding: ProviderBindingInput): string[]
  decode(stdout: string, exitCode: number | null): Pick<RuntimeOutcome, 'text' | 'outcome' | 'reason'>
  terminal(stdout: string): boolean
}

export const providerRequiredFlags: Readonly<Record<NativeAdapter, readonly string[]>> = {
  claude: [
    '--safe-mode', '--tools', '--strict-mcp-config', '--mcp-config', '--permission-mode', '--permission-prompts',
    '--no-session-persistence', '--disable-slash-commands', '--output-format', '--verbose',
  ],
  codex: ['--sandbox', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--json', '--skip-git-repo-check', '--color'],
}

function jsonLines(stdout: string): Record<string, unknown>[] {
  return stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const result: unknown = JSON.parse(line)
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid advisor event.')
    return result as Record<string, unknown>
  })
}

const claude: ProviderProtocolBinding = {
  adapter: 'claude', protocol: 'native-oneshot',
  terminal: stdout => jsonLines(stdout).some(event => event.type === 'result' && typeof event.is_error === 'boolean'),
  argv: binding => [
    '-p', '--safe-mode', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--disable-slash-commands',
    '--no-session-persistence', '--output-format', 'stream-json', '--verbose',
    ...(binding.model ? ['--model', binding.model] : []),
  ],
  decode: (stdout, code) => {
    const events = jsonLines(stdout)
    const initialization = events.find(event => event.type === 'system' && event.subtype === 'init')
    if (!initialization || !Array.isArray(initialization.tools) || initialization.tools.length !== 0) {
      return { text: null, outcome: 'failed', reason: 'Advisor did not confirm an empty tool set.' }
    }
    const terminal = [...events].reverse().find(event => event.type === 'result')
    return code === 0 && terminal && !terminal.is_error && typeof terminal.result === 'string'
      ? { text: terminal.result, outcome: 'returned', reason: null }
      : { text: null, outcome: 'failed', reason: 'Missing or failed Claude terminal result.' }
  },
}

const codex: ProviderProtocolBinding = {
  adapter: 'codex', protocol: 'native-oneshot',
  terminal: stdout => jsonLines(stdout).some(event => ['turn.completed', 'turn.failed'].includes(String(event.type))),
  argv: binding => [
    '-a', 'never', 'exec', '--sandbox', 'read-only', '--ephemeral', '--ignore-user-config',
    '--ignore-rules', '--skip-git-repo-check', '--color', 'never', '--json',
    '-c', 'mcp_servers={}', '-c', 'features.apps=false', '-c', 'features.plugins=false',
    '-c', 'web_search="disabled"', '-c', 'shell_environment_policy.inherit="none"',
    ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
    ...(binding.model ? ['--model', binding.model] : []), '-',
  ],
  decode: (stdout, code) => {
    const events = jsonLines(stdout)
    const messages = events.filter(event => event.type === 'item.completed')
      .map(event => event.item as Record<string, unknown> | undefined)
      .filter(item => item?.type === 'agent_message' && typeof item.text === 'string')
    const terminal = [...events].reverse().find(event => ['turn.completed', 'turn.failed', 'error'].includes(String(event.type)))
    return code === 0 && terminal?.type === 'turn.completed' && messages.length
      ? { text: messages.map(item => item!.text).join('\n'), outcome: 'returned', reason: null }
      : { text: null, outcome: 'failed', reason: 'Missing or failed Codex terminal result.' }
  },
}

export const nativeBindings: Readonly<Record<NativeAdapter, ProviderProtocolBinding>> = { claude, codex }
