import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ROLE_MODES, acpInitialize, inspectProfile, prepareProfileRun, probeSandboxWrites, profileEnvironment, profilePolicy,
  policyDigest, refusePermission, runAcpTurn, sandboxedLaunch, sessionModes, srtSettings, verifyProfileBinding,
} from '../dist/index.js'

// Provider layer P1 (design §3, §7, §11): ACP client, srt launcher and write probe, with fakes only.

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const agent = join(fixtures, 'fake-acp-agent.mjs')
const openSrt = join(fixtures, 'fake-srt-open.mjs')
const bwrapSrt = join(fixtures, 'fake-srt-bwrap.mjs')
const bwrapUsable = process.platform === 'linux' && existsSync('/usr/bin/bwrap')
  && spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--', '/bin/true']).status === 0

const control = (overrides = {}) => ({ shouldTerminate: () => false, onProcess: () => {}, ...overrides })
const plan = (scenario, extra = {}) => ({
  executable: agent, argv: [], cwd: tmpdir(),
  env: { PATH: process.env.PATH, FAKE_ACP_SCENARIO: scenario, ...extra },
})
const profile = (overrides = {}) => ({
  id: 'fake', adapter: 'acp', executable: agent, args: [], env: ['FAKE_ACP_SCENARIO', 'FAKE_SECRET_KEY'],
  writable_state: [], state_env: 'FAKE_CONFIG_DIR', network_allow: ['api.example.com'], node_env_proxy: true, ...overrides,
})

function context(t, srt, role = 'advisor') {
  const root = mkdtempSync(join(tmpdir(), 'cb-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { sandbox: { engine: 'srt', executable: srt, network_allow: ['api.base.example'], deny_read: ['~/.ssh'] }, data_root: root, role, home: '/home/fixture' }
}

test('srt launch always separates its own options from the agent command', t => {
  const policy = { allow_write: ['/w'], deny_read: ['/home/u/.ssh'], allowed_domains: ['b.example', 'a.example'] }
  const launch = sandboxedLaunch({ engine: 'srt', executable: '/opt/srt', network_allow: [], deny_read: [] }, policy, {
    executable: '/opt/agent', argv: ['-c', 'echo pwned; rm -rf /', 'two words'], cwd: '/w', env: { PATH: '/bin' },
  })
  t.after(() => rmSync(launch.directory, { recursive: true, force: true }))
  assert.deepEqual(launch.plan.argv, ['--settings', launch.settings_path, '--', '/opt/agent', '-c', 'echo pwned; rm -rf /', 'two words'])
  assert.equal(launch.plan.env.TMPDIR, launch.directory)
  assert.ok(launch.directory.length < 60, launch.directory)
  assert.deepEqual(JSON.parse(readFileSync(launch.settings_path, 'utf8')), srtSettings(policy))
  assert.deepEqual(srtSettings(policy).network.allowedDomains, ['a.example', 'b.example'])
})

test('local ports open only when the sandbox setting asks, and the old policy digest is unchanged', t => {
  const ctx = context(t, openSrt)
  const closed = profilePolicy(profile(), ctx)
  assert.equal('allowLocalBinding' in srtSettings(closed).network, false)
  const open = profilePolicy(profile(), { ...ctx, sandbox: { ...ctx.sandbox, allow_local_ports: true } })
  assert.equal(srtSettings(open).network.allowLocalBinding, true)
  assert.notEqual(policyDigest(open), policyDigest(closed))
})

test('native adapters are read-only advisors: as worker they report workspace none, so no edit is promised', async t => {
  const ctx = context(t, openSrt, 'worker')
  const fake = join(ctx.data_root, 'fake-codex')
  writeFileSync(fake, `#!${process.execPath}\nconsole.log(process.argv.includes('--help') ? ${JSON.stringify(['--sandbox', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--json', '--skip-git-repo-check', '--color'].join(' '))} : 'fake-codex 1.0')\n`, { mode: 0o755 })
  const native = profile({ adapter: 'native:codex', executable: fake, state_env: undefined })
  const value = (inspection, name) => inspection.binding.capabilities.find(item => item.name === name).value
  const worker = await inspectProfile(native, { ...ctx, workspace: ctx.data_root })
  assert.equal(value(worker, 'workspace'), 'none')
  const acp = await inspectProfile(profile(), { ...ctx, workspace: ctx.data_root })
  assert.equal(value(acp, 'workspace'), 'cwd')
})

test('worker_mode replaces the worker mode list, is disclosed, and a later change voids the authorization', async t => {
  const ctx = { ...context(t, openSrt, 'worker') }
  ctx.workspace = ctx.data_root
  const full = profile({ worker_mode: 'agent-full-access' })
  assert.deepEqual(sessionModes(full, 'worker'), ['agent-full-access'])
  assert.deepEqual(sessionModes(full, 'advisor'), ROLE_MODES.advisor, 'worker_mode never applies to other roles')
  assert.deepEqual(sessionModes(profile(), 'worker'), ROLE_MODES.worker)
  const { binding } = await inspectProfile(full, ctx)
  assert.match(binding.disclosure, /Worker session mode: agent-full-access \(set in providers\.yaml\); the srt sandbox above is the only write and network boundary\./)
  await verifyProfileBinding(binding, full, ctx)
  await assert.rejects(verifyProfileBinding(binding, profile(), ctx), /Worker session mode changed/)
  await assert.rejects(verifyProfileBinding(binding, profile({ worker_mode: 'other' }), ctx), /Worker session mode changed/)
  const plain = await inspectProfile(profile(), ctx)
  assert.doesNotMatch(plain.binding.disclosure, /Worker session mode/)
  await assert.rejects(verifyProfileBinding(plain.binding, full, ctx), /Worker session mode changed/)
  const advisor = await inspectProfile(full, context(t, openSrt))
  assert.doesNotMatch(advisor.binding.disclosure, /Worker session mode/)
})

test('a missing writable_state path is refused before anything runs, with the path named', async t => {
  const ctx = context(t, openSrt)
  const missing = join(ctx.data_root, 'no-such-agent-state')
  await assert.rejects(inspectProfile(profile({ writable_state: [missing] }), ctx), error => {
    assert.match(error.message, /writable_state .*no-such-agent-state does not exist/)
    assert.match(error.message, /No model call was made/)
    return true
  })
  assert.equal(existsSync(missing), false, 'contribbot must not guess and create an agent-owned path')
})

test('profile environment passes only system and declared variables, plus a dedicated state directory', t => {
  const ctx = context(t, openSrt)
  const env = profileEnvironment(profile(), ctx, {
    PATH: '/bin', HOME: '/home/u', FAKE_SECRET_KEY: 'declared', GITHUB_TOKEN: 'leak', NODE_OPTIONS: '--require evil.js', HTTPS_PROXY: 'x',
  })
  assert.equal(env.FAKE_SECRET_KEY, 'declared')
  for (const key of ['GITHUB_TOKEN', 'NODE_OPTIONS', 'HTTPS_PROXY']) assert.equal(env[key], undefined)
  assert.equal(env.FAKE_CONFIG_DIR, join(ctx.data_root, 'agents', 'fake'))
  assert.equal(env.NODE_USE_ENV_PROXY, '1')
  const policy = profilePolicy(profile({ writable_state: ['~/.fake'] }), ctx)
  assert.deepEqual(policy.allow_write, [join(ctx.data_root, 'agents', 'fake'), '/home/fixture/.fake'])
  assert.deepEqual(policy.deny_read, ['/home/fixture/.ssh'])
  assert.deepEqual(policy.allowed_domains, ['api.base.example', 'api.example.com'])
})

test('an ACP turn whose agent offers none of the role\'s modes is refused before any prompt; measured bridge modes match', async () => {
  const refused = await runAcpTurn(plan('codex-modes'), 'hello', { preferred_modes: ['dontAsk', 'acceptEdits'] }, control())
  assert.equal(refused.outcome, 'failed')
  assert.match(refused.reason, /offers session modes \[read-only, workspace-write, agent, agent-full-access\]; none of \[dontAsk, acceptEdits\].*No prompt was sent/)
  assert.equal(refused.text, null)
  const worker = await runAcpTurn(plan('codex-modes'), 'hello', { preferred_modes: ROLE_MODES.worker }, control())
  assert.match(worker.text, /mode=workspace-write/)
  const advisor = await runAcpTurn(plan('codex-modes'), 'hello', { preferred_modes: ROLE_MODES.advisor }, control())
  assert.match(advisor.text, /mode=read-only/)
  for (const permissive of ['auto', 'bypassPermissions', 'agent', 'agent-full-access', 'plan']) {
    for (const role of ['advisor', 'analyst', 'worker']) assert.ok(!ROLE_MODES[role].includes(permissive), `${role} must never pick ${permissive}`)
  }
})

test('ACP turn returns only this session\'s text and refuses permission, file and terminal requests', async () => {
  const normal = await runAcpTurn(plan('normal', { FAKE_SECRET_KEY: 'sk-fixture-secret-value' }), 'hello', { preferred_modes: ['dontAsk'] }, control())
  assert.equal(normal.outcome, 'returned')
  assert.equal(normal.text, 'Advice: 5 chars; mode=dontAsk; secret=sk-fixture-secret-value')
  assert.doesNotMatch(normal.stdout, /sk-fixture-secret-value/)
  assert.deepEqual(normal.unresolved, [])

  const asked = await runAcpTurn(plan('permission'), 'write please', {}, control())
  assert.equal(asked.outcome, 'returned')
  assert.deepEqual(JSON.parse(asked.text), { permission: { outcome: { outcome: 'selected', optionId: 'no' } }, write: true, terminal: true, mode: null })
  assert.deepEqual(refusePermission({ options: [{ optionId: 'ok', kind: 'allow_always' }] }), { outcome: { outcome: 'cancelled' } })
})

test('ACP failures are failures: crash, refusal, wrong protocol', async () => {
  const crash = await runAcpTurn(plan('crash'), 'x', {}, control())
  assert.equal(crash.outcome, 'failed')
  assert.equal(crash.text, null)
  assert.equal(crash.unresolved.length, 1)
  const refusal = await runAcpTurn(plan('refusal'), 'x', {}, control())
  assert.equal(refusal.outcome, 'failed')
  assert.match(refusal.reason, /refusal/)
  const wrong = await runAcpTurn(plan('wrong-version'), 'x', {}, control())
  assert.equal(wrong.outcome, 'failed')
  assert.match(wrong.reason, /protocol 7/)
  await assert.rejects(acpInitialize(plan('wrong-version')), /protocol 7/)
  assert.deepEqual(await acpInitialize(plan('normal')), { protocol_version: 1, agent_name: 'fake-agent', agent_version: '0.1.0' })
})

test('terminating a hung ACP turn cancels it and keeps liveness unresolved', async () => {
  let stop = false
  setTimeout(() => { stop = true }, 500)
  const result = await runAcpTurn(plan('hang'), 'x', {}, control({ shouldTerminate: () => stop }))
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.unresolved.length, 1)
})

test('a sandbox that does not confine writes is caught by the probe, and no agent starts', async t => {
  const ctx = context(t, openSrt)
  const policy = profilePolicy(profile(), ctx)
  const probe = await probeSandboxWrites(ctx.sandbox, policy, 'readonly', 'a'.repeat(64), { PATH: process.env.PATH })
  assert.equal(probe.verified, false)
  assert.deepEqual(probe.attempts, ['writable', 'writable', 'writable'])
  const log = join(ctx.data_root, 'srt.log')
  const inspected = await inspectProfile(profile({ env: ['FAKE_SRT_LOG'] }), ctx)
  assert.equal(inspected.binding.capabilities.find(item => item.name === 'write_boundary').value, 'unconfined')
  assert.match(inspected.binding.agent_version, /not started/)
  const prepared = await prepareProfileRun(inspected.binding, profile(), ctx)
  assert.equal(prepared.status, 'blocked')
  assert.equal(prepared.run, undefined)
  assert.match(prepared.reason, /No model call was made/)
  assert.equal(existsSync(log), false)
})

test('real OS confinement passes the probe; the agent runs sandboxed and its hard writes fail', { skip: !bwrapUsable && 'needs bubblewrap' }, async t => {
  const ctx = context(t, bwrapSrt)
  const readonly = await probeSandboxWrites(ctx.sandbox, profilePolicy(profile(), ctx), 'readonly', 'a'.repeat(64), { PATH: process.env.PATH })
  assert.equal(readonly.verified, true, readonly.reason)
  assert.ok(readonly.attempts.every(code => code === 'EROFS'), readonly.attempts.join())
  const workspace = await probeSandboxWrites(ctx.sandbox, profilePolicy(profile(), ctx), 'workspace', 'a'.repeat(64), { PATH: process.env.PATH })
  assert.equal(workspace.verified, true, workspace.reason)

  const inspected = await inspectProfile(profile(), ctx, 'model-x')
  const { binding } = inspected
  assert.equal(binding.protocol, 'acp')
  assert.equal(binding.agent_version, 'fake-agent 0.1.0')
  assert.equal(binding.model, 'model-x')
  assert.deepEqual(binding.capabilities.find(item => item.name === 'write_boundary'), {
    name: 'write_boundary', value: 'os_sandbox_readonly', evidence: 'probed', digest: inspected.probe.digest,
  })
  assert.match(binding.disclosure, /api\.example\.com/)
  await verifyProfileBinding(binding, profile(), ctx)
  await assert.rejects(verifyProfileBinding(binding, profile({ network_allow: ['evil.example'] }), ctx), /policy changed/)
  await assert.rejects(verifyProfileBinding({ ...binding, executable_digest: 'b'.repeat(64) }, profile(), ctx), /executable changed/)

  const target = join(mkdtempSync(join(tmpdir(), 'cb-target-')), 'file.txt')
  t.after(() => rmSync(dirname(target), { recursive: true, force: true }))
  writeFileSync(target, 'UNCHANGED')
  const hostile = profile({ env: ['FAKE_ACP_SCENARIO', 'FAKE_ACP_TARGET'] })
  process.env.FAKE_ACP_SCENARIO = 'hard-write'
  process.env.FAKE_ACP_TARGET = target
  t.after(() => { delete process.env.FAKE_ACP_SCENARIO; delete process.env.FAKE_ACP_TARGET })
  const hostileBinding = (await inspectProfile(hostile, ctx)).binding
  const prepared = await prepareProfileRun(hostileBinding, hostile, ctx)
  assert.equal(prepared.status, 'ready')
  try {
    const result = await prepared.run('please write', control())
    assert.equal(result.outcome, 'returned', result.reason ?? '')
    assert.equal(result.text, 'hard-write:EROFS')
    assert.equal(readFileSync(target, 'utf8'), 'UNCHANGED')
  }
  finally { for (const item of prepared.preparations) item.cleanup?.() }
})
