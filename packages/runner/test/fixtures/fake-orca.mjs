#!/usr/bin/env node
// Stand-in for the orca CLI. State lives in $FAKE_ORCA/state.json, every call is appended to calls.log,
// and `faults` ({ "<command>": "<fault>" }) are consumed once. Reply shapes follow Orca 1.4.281.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const home = process.env.FAKE_ORCA
const statePath = join(home, 'state.json')
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const argv = process.argv.slice(2)
const words = argv.slice(0, argv.findIndex(item => item.startsWith('--')))
const command = words.join(' ')
const flag = name => argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined
appendFileSync(join(home, 'calls.log'), `${JSON.stringify({ command, argv, remote: process.env.ORCA_ENVIRONMENT ?? null })}\n`)
const fault = state.faults?.[command]
if (fault) delete state.faults[command]
const save = () => writeFileSync(statePath, JSON.stringify(state))
save()

function reply(body, code = 0) {
  if (fault !== 'lost') process.stdout.write(JSON.stringify({ id: 'fake', ...body, _meta: { runtimeId: state.runtimeId } }))
  process.exit(fault === 'lost' ? 137 : code)
}
const ok = result => reply({ ok: true, result })
const fail = (code, message = code) => reply({ ok: false, error: { code, message } }, 1)

if (fault && fault !== 'lost') fail(fault)
if (fault === 'lost' && state.lostBeforeEffect) reply({})
const byPath = value => value?.replace(/^path:/, '')

if (command === 'status') ok({ runtime: { reachable: state.reachable, runtimeId: state.runtimeId, state: 'graph_not_ready' } })
if (command === 'repo list') ok({ repos: state.repos.map(path => ({ id: path, path })) })
if (command === 'agent installed') ok({ agents: state.installed.map(id => ({ id, name: id })) })
if (command === 'worktree list') ok({ worktrees: state.worktrees, truncated: state.truncated ?? false, totalCount: state.worktrees.length })
if (command === 'worktree create') {
  const repository = byPath(flag('repo'))
  if (!state.repos.includes(repository)) fail('repo_not_found')
  let name = flag('name')
  while (state.worktrees.some(item => item.name === name)) name += '-2'
  const path = join(home, 'workspaces', name)
  execFileSync('git', ['-C', repository, 'worktree', 'add', '-q', '-b', name, path, flag('base-branch')])
  const worktree = { name, path, branch: `refs/heads/${name}`, comment: flag('comment') }
  state.worktrees.push(worktree)
  save()
  ok({ worktree })
}
if (command === 'agent list') {
  ok({ agents: state.agents.filter(item => item.worktree === byPath(flag('worktree'))), truncated: false })
}
if (command === 'agent launch') {
  const [id, prompt] = [flag('retry-launch'), flag('prompt')]
  const known = state.operations[id]
  if (known && known !== prompt) fail('agent_session_operation_conflict')
  if (!known) {
    state.operations[id] = prompt
    state.agents.push({ worktree: byPath(flag('worktree')), agent: flag('agent'), state: 'working' })
    save()
  }
  ok({ outcome: { kind: 'terminal', handle: 'term_fake' }, operationId: id })
}
fail('unknown_command', command)
