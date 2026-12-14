import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CHECKS, gitConversionSupported, nodeSupported, readInspection, renderReport, runVerify } from './verify-local.mjs'

// pnpm verify:local (1.0 exit conditions 2 and 6 on the user's machine). Every command goes through
// an injected runner here, so nothing real is executed.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function home(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-local-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.contribbot'))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, '.contribbot', name), text)
  return root
}

const satisfied = profile => JSON.stringify({ schema_version: 1, binding: { profile, adapter: 'acp' }, probe: { verified: true }, role_check: { satisfied: true, missing: [] } })
const unsatisfied = JSON.stringify({ schema_version: 1, error: { code: 'role_unsatisfied', message: 'no' },
  role_check: { satisfied: false, missing: ['write_boundary: needs workspace_write, found os_sandbox_readonly.'] } })

function fakeRun(calls, { failing = [], missing = [] } = {}) {
  return (command, args) => {
    calls.push([command, ...args].join(' '))
    if (missing.includes(command)) return { status: null, stdout: '', stderr: '', missing: true, ms: 0 }
    if (command === 'pnpm') return { status: failing.includes(args.at(-1)) ? 1 : 0, stdout: 'ok\nboom', stderr: '', ms: 1500 }
    if (args.includes('inspect')) {
      const profile = args[args.indexOf('--profile') + 1]
      const role = args[args.indexOf('--role') + 1]
      return role === 'worker' ? { status: 1, stdout: unsatisfied, stderr: '' } : { status: 0, stdout: satisfied(profile), stderr: '' }
    }
    if (args.some(arg => arg.endsWith('consult-smoke.mjs'))) return { status: 0, stdout: '{"phase":"passed"}', stderr: '' }
    return { status: 0, stdout: command === 'node' ? 'v24.1.0\n' : `${command} 1.0\n`, stderr: '' }
  }
}

test('inspects every profile for every role and reports which roles have two Agents', (t) => {
  const dir = home(t, { 'providers.yaml': 'profiles:\n  gemini: {}\n  claude: {}\nroles:\n  advisor: gemini\n' })
  const calls = []
  const result = runVerify({ repo, home: dir, run: fakeRun(calls, { missing: ['srt'] }) })
  assert.equal(result.failed, false)
  assert.deepEqual(CHECKS.map(check => calls.includes(`pnpm ${check.args.join(' ')}`)), CHECKS.map(() => true))
  assert.equal(result.inspections.length, 6)
  assert.deepEqual(result.ready, { advisor: ['gemini', 'claude'], analyst: ['gemini', 'claude'], worker: [] })
  assert.equal(result.environment.find(item => item.label === 'srt').value, '未安装')
  assert.ok(!calls.some(call => call.includes('consult-smoke')), 'no real model call without --real-calls')
  assert.ok(calls.filter(call => call.includes('--role analyst')).every(call => call.includes('--output-schema')))
  assert.ok(calls.filter(call => call.includes('--role advisor')).every(call => !call.includes('--output-schema')))

  const report = renderReport(result)
  assert.match(report, /\| worker \| — \| \*\*不够\*\* \|/)
  assert.match(report, /contribbot --profile gemini patrol <owner\/repo>/)
  assert.match(report, /needs workspace_write/)
})

test('fails on a failed check, a legacy codex backend, an unsatisfied chosen role or a missing providers.yaml', (t) => {
  const calls = []
  const dir = home(t, { 'agent.json': '{"backend":"codex"}', 'providers.yaml': 'profiles:\n  only: {}\nroles:\n  worker: only\n' })
  const result = runVerify({ repo, home: dir, run: fakeRun(calls, { failing: ['test'] }) })
  assert.equal(result.failed, true)
  assert.equal(result.checks.find(item => item.id === 'test').status, 'fail')
  assert.equal(result.legacy.status, 'fail')
  assert.equal(result.inspections.find(item => item.role === 'worker').chosen, true)
  assert.match(renderReport(result), /\*\*失败\*\*/)
  // Colored runner output shows as plain text in the report.
  const colored = { ...result, checks: result.checks.map(item => ({ ...item, detail: '\u001B[31mFAIL\u001B[39m x' })) }
  assert.doesNotMatch(renderReport(colored), /\u001B/)
  assert.match(renderReport(colored), /FAIL x/)

  const empty = runVerify({ repo, home: home(t), run: fakeRun([]), skipChecks: true })
  assert.equal(empty.failed, true)
  assert.match(renderReport(empty), /providers\.yaml 不存在/)
  assert.ok(empty.checks.every(item => item.status === 'skipped'))
})

test('--real-calls runs one Consult smoke per advisor profile, after building MCP', (t) => {
  const dir = home(t, { 'providers.yaml': 'profiles:\n  a: {}\n  b: {}\nroles: {}\n' })
  const calls = []
  const result = runVerify({ repo, home: dir, run: fakeRun(calls), skipChecks: true, realCalls: true })
  assert.deepEqual(result.consults.map(item => [item.profile, item.status]), [['a', 'pass'], ['b', 'pass']])
  assert.ok(calls.indexOf('pnpm -s --filter contribbot-mcp build') < calls.findIndex(call => call.includes('consult-smoke')))
})

test('readInspection reports a crashed runner as a failure with its output', () => {
  assert.deepEqual(readInspection({ status: 1, stdout: '', stderr: 'spawn srt ENOENT' }), { status: 'fail', detail: 'spawn srt ENOENT' })
})

test('Node below 22.18 is flagged and fails the run', (t) => {
  assert.deepEqual(['v20.19.2', 'v22.17.9', 'v22.18.0', 'v24.1.0', 'x'].map(nodeSupported), [false, false, true, true, false])
  const dir = home(t, { 'providers.yaml': 'profiles: {}\nroles: {}\n' })
  const old = (command, args) => command === 'node' ? { status: 0, stdout: 'v20.19.2\n', stderr: '' } : fakeRun([])(command, args)
  const result = runVerify({ repo, home: dir, run: old, skipChecks: true })
  assert.equal(result.failed, true)
  assert.match(renderReport(result), /v20\.19\.2 \| \*\*需要 ≥ 22\.18\.0\*\*/)
})

test('flags Git older than 2.42 without failing the run', () => {
  assert.equal(gitConversionSupported('git version 2.39.5 (Apple Git-154)'), false)
  assert.equal(gitConversionSupported('git version 2.42.0'), true)
  assert.equal(gitConversionSupported('git version 2.47.3'), true)
  assert.equal(gitConversionSupported('git version 3.0.1'), true)
})
