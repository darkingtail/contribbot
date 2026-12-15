import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'
import {
  ProvidersConfigMissingError, checkRole, expandHome, parseProvidersConfig, readProvidersConfig, selectProfile,
} from '../dist/provider/config.js'
import { bindingSchema, grantSpecSchema } from '../dist/consult/contracts.js'
import { ConsultStore } from '../dist/consult/store.js'

// Provider layer design §4–6 and §8.1 (P1): configuration, role checks and binding v2.

const sha = 'a'.repeat(64)
const config = {
  version: 1,
  sandbox: { engine: 'srt', executable: '/opt/srt/bin/srt', network_allow: ['api.example.com'] },
  profiles: {
    first: { executable: '/opt/agents/first-acp', env: ['FIRST_API_KEY'], writable_state: ['~/.first'], state_env: 'FIRST_CONFIG_DIR' },
    second: { adapter: 'native:second', executable: '/opt/agents/second', args: ['--quiet'] },
  },
  roles: { advisor: 'first', analyst: 'second' },
}

test('parses a valid configuration with defaults', () => {
  const parsed = parseProvidersConfig(stringify(config))
  assert.equal(parsed.profiles.first.adapter, 'acp')
  assert.deepEqual(parsed.profiles.second.env, [])
  assert.equal(parsed.profiles.first.node_env_proxy, false)
  assert.deepEqual(parsed.sandbox.deny_read, [])
  assert.equal(parsed.profiles.first.worker_mode, undefined)
  const full = parseProvidersConfig(stringify({ ...config, profiles: { ...config.profiles, first: { ...config.profiles.first, worker_mode: 'agent-full-access' } } }))
  assert.equal(full.profiles.first.worker_mode, 'agent-full-access')
})

test('rejects unsafe or ambiguous configuration with the field named', () => {
  const variants = [
    [{ ...config, profiles: { 'Bad Id': config.profiles.first } }, /Profile id/],
    [{ ...config, profiles: { first: { ...config.profiles.first, executable: 'first-acp' } } }, /absolute/],
    [{ ...config, profiles: { first: { ...config.profiles.first, executable: 'C:/agents/run.cmd' } } }, /shell wrapper/],
    [{ ...config, profiles: { first: { ...config.profiles.first, env: ['API_KEY=secret'] } } }, /env/],
    [{ ...config, profiles: { ...config.profiles, second: { ...config.profiles.second, worker_mode: 'full' } } }, /worker_mode applies only to adapter "acp"/],
    [{ ...config, profiles: { first: { ...config.profiles.first, worker_mode: 'bad mode' } } }, /worker_mode/],
    [{ ...config, profiles: { first: { ...config.profiles.first, adapter: 'shell' } } }, /Adapter/],
    [{ ...config, profiles: { first: { ...config.profiles.first, writable_state: ['relative/dir'] } } }, /writable_state/],
    [{ ...config, sandbox: { ...config.sandbox, network_allow: ['https://api.example.com'] } }, /domain/],
    // A bare IP would open every port; IP literals need exactly one port.
    ...['127.0.0.1', '127.0.0.1:0', '127.0.0.1:65536', '256.0.0.1:80', 'localhost:80', '[::1]:80'].map(entry =>
      [{ ...config, sandbox: { ...config.sandbox, network_allow: [entry] } }, /IPv4 address with a port/]),
    [{ ...config, roles: { worker: 'missing' } }, /unknown profile missing/],
    [{ ...config, extra: true }, /Unrecognized key/],
  ]
  for (const [value, message] of variants) assert.throws(() => parseProvidersConfig(stringify(value)), message)
  assert.throws(() => parseProvidersConfig('version: 1\nversion: 1\n'), /Invalid/)
})

test('reads from the data root and says where the file is missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'providers-'))
  try {
    assert.throws(() => readProvidersConfig(root), error => error instanceof ProvidersConfigMissingError && error.path === join(root, 'providers.yaml'))
    writeFileSync(join(root, 'providers.yaml'), stringify(config))
    assert.equal(readProvidersConfig(root).roles.advisor, 'first')
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})

test('selects the explicit profile or the role default, never another one', () => {
  const parsed = parseProvidersConfig(stringify(config))
  assert.equal(selectProfile(parsed, 'advisor').id, 'first')
  assert.equal(selectProfile(parsed, 'advisor', 'second').id, 'second')
  assert.throws(() => selectProfile(parsed, 'worker'), /No profile chosen for role worker/)
  assert.throws(() => selectProfile(parsed, 'advisor', 'third'), /Unknown provider profile third/)
  assert.equal(expandHome('~/.first', '/home/u'), '/home/u/.first')
})

test('roles accept only probed evidence of the required boundary', () => {
  const evidence = (name, value, kind = 'probed') => ({ name, value, evidence: kind, digest: sha })
  assert.equal(checkRole('advisor', [evidence('write_boundary', 'os_sandbox_readonly'), evidence('output', 'text', 'declared')]).satisfied, true)
  const declared = checkRole('advisor', [evidence('write_boundary', 'os_sandbox_readonly', 'declared'), evidence('output', 'text')])
  assert.deepEqual(declared.missing, ['write_boundary: os_sandbox_readonly is only declared; it must be probed on this machine.'])
  const clientOnly = checkRole('advisor', [evidence('write_boundary', 'client_denied'), evidence('output', 'text')])
  assert.match(clientOnly.missing[0], /needs os_sandbox_readonly, found client_denied/)
  const analyst = checkRole('analyst', [evidence('write_boundary', 'os_sandbox_readonly'), evidence('output', 'text')])
  assert.match(analyst.missing[0], /output: needs structured_validated/)
  const worker = checkRole('worker', [evidence('write_boundary', 'workspace_write')])
  assert.deepEqual(worker.missing, ['workspace: needs cwd, nothing recorded.'])
})

const binding = {
  profile: 'first', adapter: 'acp', executable: '/opt/agents/first-acp', executable_digest: sha,
  agent_version: '1.0.0', binding_version: '2', model: null, protocol: 'acp', transport: 'acp-stdio',
  execution_location: 'local', model_location: 'unknown',
  sandbox: { engine: 'srt', executable: '/opt/srt/bin/srt', executable_digest: sha, policy_digest: sha },
  capabilities: [{ name: 'write_boundary', value: 'os_sandbox_readonly', evidence: 'probed', digest: sha }],
  read_boundary: 'credential_paths_denied', disclosure: 'Fixture.', disclosure_digest: sha,
}

test('binding v2 names a profile, and protocol, adapter and transport agree', () => {
  assert.equal(bindingSchema.parse(binding).profile, 'first')
  assert.throws(() => bindingSchema.parse({ ...binding, protocol: 'native-oneshot' }), /ACP adapters/)
  assert.throws(() => bindingSchema.parse({ ...binding, binding_version: '1' }))
  assert.throws(() => bindingSchema.parse({ ...binding, runtime: 'first' }), /Unrecognized key/)
  assert.throws(() => bindingSchema.parse({ ...binding, capabilities: [{ ...binding.capabilities[0], value: 'tool_free' }] }), /Unknown write_boundary/)
  assert.throws(() => bindingSchema.parse({ ...binding, capabilities: [binding.capabilities[0], binding.capabilities[0]] }), /once/)
  const spec = { source: 'policy_acknowledged', workspace: '/w', purposes: ['design'], scope: { categories: ['question'], paths: [] },
    max_turns: 1, policy: { path: '/p', digest: sha } }
  assert.equal(grantSpecSchema.parse({ ...spec, profiles: [{ profile: 'first', disclosure_digest: sha }] }).profiles.length, 1)
  assert.throws(() => grantSpecSchema.parse({ ...spec, runtimes: [{ runtime: 'first', disclosure_digest: sha }] }))
})

test('stored binding v1 records are refused with a recovery path, not silently mapped', () => {
  const directory = mkdtempSync(join(tmpdir(), 'consult-v1-'))
  try {
    mkdirSync(join(directory, 'consult'), { recursive: true })
    const legacy = { version: 1, grants: [], discussions: [{ id: 'd', turns: [{ binding: { runtime: 'old', binding_version: '1' } }] }] }
    const store = new ConsultStore(directory, { todos: {}, transactions: {}, processes: {} })
    writeFileSync(join(directory, 'consult', 'discussions.yaml'), stringify(legacy))
    assert.throws(() => store.read(), /binding v1.*no longer supported.*data:reset/s)
  }
  finally { rmSync(directory, { recursive: true, force: true }) }
})

test('core source names no agent', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const files = readdirSync(root, { recursive: true }).filter(name => String(name).endsWith('.ts'))
  const named = files.filter(name => /['"](?:claude|codex|gemini)['"]/i.test(readFileSync(join(root, String(name)), 'utf8')))
  assert.deepEqual(named, [])
})

test('a local BYOK proxy can be allow-listed by address and port', () => {
  const parsed = parseProvidersConfig(stringify({
    ...config, sandbox: { ...config.sandbox, network_allow: ['api.example.com', '127.0.0.1:15721'] },
  }))
  assert.deepEqual(parsed.sandbox.network_allow, ['api.example.com', '127.0.0.1:15721'])
})
