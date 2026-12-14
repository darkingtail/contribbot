import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'smol-toml'
import { planSetup, planRemove, applySetup, parseArguments } from './dev-setup.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contribbot-dev-'))
  const repo = path.join(root, 'repo with spaces')
  const home = path.join(root, 'home')
  const codexHome = path.join(home, 'custom-codex')
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, value)
  }
  const skill = (dir, name = 'contribbot:init') => write(path.join(dir, 'SKILL.md'), `---\nname: "${name}"\n---\nHello`)
  const source = path.join(repo, 'skills', 'init')
  skill(source)
  write(path.join(repo, 'packages/mcp/node_modules/tsx/dist/cli.mjs'), '')
  write(path.join(repo, 'packages/mcp/src/mcp/index.ts'), '')
  write(path.join(repo, 'package.json'), '{"name":"contribbot"}')
  write(path.join(repo, 'packages/mcp/package.json'), '{"name":"contribbot-mcp","type":"module"}')
  write(path.join(repo, 'packages/mcp/tsconfig.json'), '{}')
  write(path.join(repo, 'packages/mcp/src/cli/execution.ts'), '')
  write(path.join(repo, 'packages/mcp/node_modules/tsx/package.json'),
    '{"name":"tsx","exports":{"./esm/api":"./api.mjs"}}')
  write(path.join(repo, 'packages/mcp/node_modules/tsx/api.mjs'), '')
  skill(path.join(repo, 'skills/todo'), 'contribbot:todo')
  write(path.join(repo, 'skills/todo/scripts/contribbot-exec.mjs'),
    fs.readFileSync(fileURLToPath(new URL('../skills/todo/scripts/contribbot-exec.mjs', import.meta.url)), 'utf8'))
  write(path.join(repo, 'scripts/source-condition.mjs'), '')
  write(path.join(repo, 'scripts/dev-mcp.mjs'), '')
  write(path.join(repo, 'scripts/source-launch.mjs'), '')
  write(path.join(repo, 'packages/runner/src/cli.ts'), '')
  write(path.join(repo, 'packages/runner/tsconfig.json'), '{}')
  skill(path.join(repo, 'skills/consult'), 'contribbot:consult')
  write(path.join(repo, 'skills/consult/scripts/contribbot-run.mjs'), '')
  const configPath = path.join(codexHome, 'config.toml')
  write(configPath, '# original comment\nmodel = "example"\n[mcp_servers.other]\ncommand = "keep"\n[mcp_servers.contribbot]\ncommand = "npx"\nargs = ["contribbot-mcp"]\nstartup_timeout_sec = 40\n[mcp_servers.contribbot.env]\nEXAMPLE = "preserve"\n')
  const destination = path.join(home, '.agents/skills/contribbot-init')
  const legacy = path.join(codexHome, 'skills/init')
  // Remove junctions explicitly so cleanup cannot traverse repository targets.
  t.after(() => {
    for (const dir of [destination, legacy, path.join(home, '.agents/skills/contribbot-todo'), path.join(home, '.agents/skills/contribbot-consult')]) {
      if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir)
    }
    assert.ok(root.startsWith(path.join(os.tmpdir(), 'contribbot-dev-')))
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { repo, home, codexHome, configPath, source, destination, legacy, write, skill }
}

test('plan is read-only; setup preserves settings, backs up copies and is idempotent', t => {
  const f = fixture(t)
  f.skill(f.legacy)
  const unrelated = path.join(f.codexHome, 'skills/other/SKILL.md')
  f.write(unrelated, 'unrelated')
  const before = fs.readFileSync(f.configPath, 'utf8')
  const plan = planSetup(f)
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before)
  assert.equal(fs.existsSync(f.destination), false)
  const backups = applySetup(plan)
  assert.equal(backups.length, 2)
  assert.equal(fs.readFileSync(backups[0], 'utf8'), before)
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated')
  assert.equal(fs.existsSync(f.legacy), false)
  assert.equal(fs.realpathSync(f.destination), fs.realpathSync(f.source))
  const config = parse(fs.readFileSync(f.configPath, 'utf8'))
  assert.equal(config.model, 'example')
  assert.equal(config.mcp_servers.other.command, 'keep')
  assert.equal(config.mcp_servers.contribbot.env.EXAMPLE, 'preserve')
  assert.equal(config.mcp_servers.contribbot.startup_timeout_sec, 40)
  assert.equal(config.mcp_servers.contribbot.command, process.execPath)
  assert.deepEqual(config.mcp_servers.contribbot.args, [path.join(f.repo, 'scripts/dev-mcp.mjs')])
  f.write(path.join(f.source, 'SKILL.md'), 'edited live')
  assert.equal(fs.readFileSync(path.join(f.destination, 'SKILL.md'), 'utf8'), 'edited live')
  f.skill(f.source)
  const second = planSetup(f)
  assert.equal(second.changed, false)
  assert.deepEqual(applySetup(second), [])
})

test('refuses unrelated destination before any changes', t => {
  const f = fixture(t)
  f.skill(f.destination, 'another:init')
  assert.throws(() => planSetup(f), /Unrelated/)
  assert.equal(parse(fs.readFileSync(f.configPath, 'utf8')).mcp_servers.contribbot.command, 'npx')
})

test('deduplicates renamed legacy contribbot copies but leaves unrelated init alone', t => {
  const f = fixture(t)
  f.skill(f.legacy, 'other:init')
  const renamed = path.join(f.codexHome, 'skills/my-init')
  f.skill(renamed)
  applySetup(planSetup(f))
  assert.ok(fs.existsSync(f.legacy))
  assert.equal(fs.existsSync(renamed), false)
})

test('malformed TOML and missing dependencies fail without moving skills', t => {
  const f = fixture(t)
  f.skill(f.legacy)
  f.write(f.configPath, '[invalid')
  assert.throws(() => planSetup(f))
  assert.ok(fs.existsSync(f.legacy))
  f.write(f.configPath, '')
  fs.unlinkSync(path.join(f.repo, 'packages/mcp/node_modules/tsx/package.json'))
  assert.throws(() => planSetup(f), /pnpm install/)
})

test('detects changed config between planning and applying', t => {
  const f = fixture(t)
  f.skill(f.legacy)
  const plan = planSetup(f)
  f.write(f.configPath, 'model = "new-value"\n')
  assert.throws(() => applySetup(plan), /changed since planning/)
  assert.ok(fs.existsSync(f.legacy))
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), 'model = "new-value"\n')
})

test('rolls back moved copies on link failure without deleting a competing destination', t => {
  const f = fixture(t)
  f.skill(f.legacy)
  const plan = planSetup(f)
  f.skill(f.destination, 'other:init')
  assert.throws(() => applySetup(plan), /EEXIST/)
  assert.ok(fs.existsSync(f.legacy))
  assert.match(fs.readFileSync(path.join(f.destination, 'SKILL.md'), 'utf8'), /other:init/)
  assert.equal(parse(fs.readFileSync(f.configPath, 'utf8')).mcp_servers.contribbot.command, 'npx')
})

test('fresh home creates a config; current links need no backup', t => {
  const f = fixture(t)
  fs.unlinkSync(f.configPath)
  applySetup(planSetup(f))
  assert.equal(planSetup(f).changed, false)
})

test('HTTP entries and enabled duplicate plugins are not silently replaced', t => {
  const f = fixture(t)
  f.write(f.configPath, '[mcp_servers.contribbot]\nurl = "http://localhost:9999"\n')
  assert.throws(() => planSetup(f), /HTTP/)
  f.write(f.configPath, '[plugins."contribbot@local"]\nenabled = true\n')
  assert.throws(() => planSetup(f), /plugin/)
})

test('refuses to move a skill whose identity changed after planning', t => {
  const f = fixture(t)
  f.skill(f.legacy)
  const plan = planSetup(f)
  f.skill(f.legacy, 'unrelated:init')
  assert.throws(() => applySetup(plan), /Skill changed/)
  assert.match(fs.readFileSync(path.join(f.legacy, 'SKILL.md'), 'utf8'), /unrelated:init/)
  assert.equal(fs.existsSync(f.destination), false)
})

test('backs up copies beside the physical skills root when that root is redirected', t => {
  const f = fixture(t)
  const physical = path.join(f.home, 'redirected', 'skills')
  const root = path.dirname(f.legacy)
  fs.mkdirSync(physical, { recursive: true })
  fs.symlinkSync(physical, root, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(() => { if (fs.existsSync(root)) fs.unlinkSync(root) })
  f.skill(f.legacy)
  const backups = applySetup(planSetup(f))
  // Beside the resolved folder: on macOS the home fixture itself is under the /var -> /private/var link.
  assert.ok(backups.some(file => file.startsWith(path.join(path.dirname(fs.realpathSync(physical)), 'contribbot-dev-backups'))), backups.join('\n'))
  assert.equal(planSetup(f).changed, false)
})

test('CODEX_HOME from the environment changes config and legacy location, not user skills', t => {
  const f = fixture(t)
  const previous = process.env.CODEX_HOME
  try {
    process.env.CODEX_HOME = f.codexHome
    const plan = planSetup({ repo: f.repo, home: f.home })
    assert.equal(plan.configPath, f.configPath)
    assert.equal(plan.skills.find(skill => skill.name === 'contribbot:init').destination, f.destination)
  }
  finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  }
})

test('updates an existing repository MCP override, preserving local settings and backing it up', t => {
  const f = fixture(t)
  const local = path.join(f.repo, '.codex/config.toml')
  const before = 'model = "local"\n[mcp_servers.contribbot]\ncommand = "node"\nargs = ["old-dist.js"]\ntool_timeout_sec = 90\n'
  f.write(local, before)
  const backups = applySetup(planSetup(f))
  const config = parse(fs.readFileSync(local, 'utf8'))
  assert.equal(config.model, 'local')
  assert.equal(config.mcp_servers.contribbot.tool_timeout_sec, 90)
  assert.deepEqual(config.mcp_servers.contribbot.args, [path.join(f.repo, 'scripts/dev-mcp.mjs')])
  const backup = backups.find(file => file.startsWith(path.join(f.repo, '.codex')))
  assert.equal(fs.readFileSync(backup, 'utf8'), before)
  assert.equal(planSetup(f).changed, false)
})

test('does not add a repository MCP override when none exists', t => {
  const f = fixture(t)
  const local = path.join(f.repo, '.codex/config.toml')
  f.write(local, '# keep formatting\nmodel = "local"\n')
  applySetup(planSetup(f))
  assert.equal(fs.readFileSync(local, 'utf8'), '# keep formatting\nmodel = "local"\n')
})

test('rejects repository-local duplicate plugins even without a local MCP entry', t => {
  const f = fixture(t)
  const local = path.join(f.repo, '.codex/config.toml')
  f.write(local, '[plugins."contribbot@local"]\nenabled = true\n')
  assert.throws(() => planSetup(f), /plugin/)
  f.write(local, '[plugins."contribbot@local"]\nenabled = true\n[mcp_servers.contribbot]\ncommand = "node"\n')
  assert.throws(() => planSetup(f), /plugin/)
})

test('a second config write failure rolls back the first config and skills', t => {
  const f = fixture(t)
  f.skill(f.legacy)
  const local = path.join(f.repo, '.codex/config.toml')
  const before = '[mcp_servers.contribbot]\ncommand = "node"\nargs = ["old-dist.js"]\n'
  f.write(local, before)
  const original = fs.readFileSync(f.configPath, 'utf8')
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === local) throw new Error('simulated second-config failure')
    return rename(source, destination)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => applySetup(planSetup(f)), /simulated/)
    assert.equal(fs.readFileSync(f.configPath, 'utf8'), original)
    assert.equal(fs.readFileSync(local, 'utf8'), before)
    assert.ok(fs.existsSync(f.legacy))
    assert.equal(fs.existsSync(f.destination), false)
    fs.unlinkSync(f.configPath)
    assert.throws(() => applySetup(planSetup(f)), /simulated/)
    assert.equal(fs.existsSync(f.configPath), false)
    assert.ok(fs.existsSync(f.legacy))
  }
  finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('remove backs up configs, preserves unrelated values and unlinks without deleting source', t => {
  const f = fixture(t)
  const local = path.join(f.repo, '.codex/config.toml')
  f.write(local, '[mcp_servers.contribbot]\ncommand = "node"\n')
  applySetup(planSetup(f))
  const before = fs.readFileSync(f.configPath, 'utf8')
  const plan = planRemove(f)
  assert.ok(fs.existsSync(f.destination))
  const backups = applySetup(plan)
  assert.equal(backups.length, 2)
  assert.equal(fs.readFileSync(backups[0], 'utf8'), before)
  const expected = parse(before)
  delete expected.mcp_servers.contribbot
  assert.deepEqual(parse(fs.readFileSync(f.configPath, 'utf8')), expected)
  assert.deepEqual(parse(fs.readFileSync(local, 'utf8')), {})
  assert.ok(fs.existsSync(path.join(f.source, 'SKILL.md')))
  assert.equal(fs.existsSync(f.destination), false)
  assert.equal(planRemove(f).changed, false)
})

test('verified removal cleans only its own config backups, preserving setup backups', t => {
  const f = fixture(t)
  const oldBackups = applySetup(planSetup(f))
  const plan = planRemove(f)
  plan.cleanupConfigBackups = true
  assert.deepEqual(applySetup(plan), [])
  assert.ok(oldBackups.every(file => fs.existsSync(file)))
  assert.equal(planRemove(f).changed, false)
})

test('remove recognizes only the exact previous tsx config shapes owned by this checkout', t => {
  const f = fixture(t)
  const paths = [
    path.join(f.repo, 'packages/mcp/node_modules/tsx/dist/cli.mjs'),
    path.join(f.repo, 'packages/mcp/src/mcp/index.ts'),
  ]
  const config = args => f.write(f.configPath, `[mcp_servers.contribbot]\ncommand="node"\nargs=${JSON.stringify(args)}\n`)
  for (const args of [paths, ['--conditions=contribbot-source', ...paths]]) {
    config(args)
    assert.equal(planRemove(f).configs.length, 1)
    applySetup(planRemove(f))
    assert.equal(parse(fs.readFileSync(f.configPath, 'utf8')).mcp_servers?.contribbot, undefined)
  }
  for (const args of [[...paths, '--other'], [paths[0], '--conditions=contribbot-source', paths[1]],
    ['--conditions=contribbot-source', path.join(f.repo, 'scripts/dev-mcp.mjs')]]) {
    config(args)
    assert.equal(planRemove(f).configs.length, 0)
    assert.equal(planRemove(f).warnings.length, 1)
  }
})

test('remove preserves MCP and skills belonging to another installation', t => {
  const f = fixture(t)
  f.skill(f.destination, 'contribbot:init')
  const plan = planRemove(f)
  assert.equal(plan.changed, false)
  assert.equal(plan.warnings.length, 2)
  assert.deepEqual(applySetup(plan), [])
  assert.ok(fs.existsSync(f.destination))
  assert.equal(parse(fs.readFileSync(f.configPath, 'utf8')).mcp_servers.contribbot.command, 'npx')
})

test('remove still works when dependencies and a source skill have been deleted', t => {
  const f = fixture(t)
  applySetup(planSetup(f))
  fs.unlinkSync(path.join(f.repo, 'packages/mcp/node_modules/tsx/dist/cli.mjs'))
  fs.unlinkSync(path.join(f.source, 'SKILL.md'))
  fs.rmdirSync(f.source)
  const plan = planRemove(f)
  assert.equal(plan.removals.length, 3)
  applySetup(plan)
  assert.equal(planRemove(f).changed, false)
})

test('failed removal restores links and config, retaining recovery backups', t => {
  const f = fixture(t)
  applySetup(planSetup(f))
  const before = fs.readFileSync(f.configPath, 'utf8')
  const plan = planRemove(f)
  plan.cleanupConfigBackups = true
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === f.configPath) throw new Error('simulated remove failure')
    return rename(source, destination)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => applySetup(plan), /simulated/) }
  finally { mock.mock.restore(); syncBuiltinESMExports() }
  assert.equal(fs.realpathSync(f.destination), fs.realpathSync(f.source))
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), before)
  const backupRoot = path.join(f.codexHome, 'contribbot-dev-backups')
  assert.equal(fs.readdirSync(backupRoot).length, 2)
})

test('remove refuses a link replaced after planning', t => {
  const f = fixture(t)
  applySetup(planSetup(f))
  const plan = planRemove(f)
  fs.unlinkSync(f.destination)
  f.skill(f.destination, 'unrelated:init')
  assert.throws(() => applySetup(plan), /Removal link changed/)
  assert.match(fs.readFileSync(path.join(f.destination, 'SKILL.md'), 'utf8'), /unrelated/)
  assert.ok(parse(fs.readFileSync(f.configPath, 'utf8')).mcp_servers.contribbot)
})

test('post-write verification failure preserves config backups and concurrent edits', t => {
  const f = fixture(t)
  applySetup(planSetup(f))
  const plan = planRemove(f)
  plan.cleanupConfigBackups = true
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (source, destination) => {
    const result = rename(source, destination)
    if (destination === f.configPath) f.write(destination, 'model = "concurrent-edit"\n')
    return result
  })
  syncBuiltinESMExports()
  try { assert.throws(() => applySetup(plan), /manual recovery/) }
  finally { mock.mock.restore(); syncBuiltinESMExports() }
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), 'model = "concurrent-edit"\n')
  assert.equal(fs.realpathSync(f.destination), fs.realpathSync(f.source))
  assert.equal(fs.readdirSync(path.join(f.codexHome, 'contribbot-dev-backups')).length, 2)
})

test('remove preserves unrelated TOML datetime values', t => {
  const f = fixture(t)
  applySetup(planSetup(f))
  fs.appendFileSync(f.configPath, '\n[custom]\nsaved_at = 2026-09-15T10:00:00Z\nlocal_date = 2026-09-15\n')
  const before = parse(fs.readFileSync(f.configPath, 'utf8'))
  applySetup(planRemove(f))
  const after = parse(fs.readFileSync(f.configPath, 'utf8'))
  assert.deepEqual(after.custom, before.custom)
})

// Package boundary K2 (docs/plans/2026-12-06-package-boundary-design.md §4.2–4.3): registrations can
// point at a usage copy, and each host is one module. Claude Code tests pass an explicit env so a
// real CLAUDE_CONFIG_DIR in the test environment is never read or written.
const claudeOnly = f => ({ ...f, env: {}, hosts: ['claude-code'] })
const claudeJson = f => path.join(f.home, '.claude.json')
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))

function copyCheckout(f, name) {
  const copy = path.join(path.dirname(f.repo), name)
  fs.cpSync(f.repo, copy, { recursive: true })
  return copy
}

test('setup and removal follow the chosen checkout; switching relinks and backs up the previous links', t => {
  const f = fixture(t)
  const copy = copyCheckout(f, 'usage copy')
  applySetup(planSetup(f))
  const switched = planSetup({ ...f, repo: copy })
  assert.equal(switched.moves.length, 3)
  assert.ok(switched.moves.every(directory => fs.lstatSync(directory).isSymbolicLink()))
  applySetup(switched)
  assert.deepEqual(parse(fs.readFileSync(f.configPath, 'utf8')).mcp_servers.contribbot.args, [path.join(copy, 'scripts/dev-mcp.mjs')])
  assert.equal(fs.realpathSync(f.destination), fs.realpathSync(path.join(copy, 'skills/init')))
  assert.equal(planSetup({ ...f, repo: copy }).changed, false)

  const other = planRemove(f)
  assert.equal(other.changed, false)
  assert.equal(other.warnings.length, 4)
  applySetup(planRemove({ ...f, repo: copy }))
  assert.equal(parse(fs.readFileSync(f.configPath, 'utf8')).mcp_servers?.contribbot, undefined)
  assert.equal(fs.existsSync(f.destination), false)
})

test('setup refuses a directory that is not a contribbot checkout', t => {
  const f = fixture(t)
  f.write(path.join(f.repo, 'package.json'), '{"name":"something-else"}')
  assert.throws(() => planSetup(f), /Not a contribbot source checkout/)
})

test('Claude Code registers a user-scope stdio entry, preserving other state, and removes only its own', t => {
  const f = fixture(t)
  const file = claudeJson(f)
  f.write(file, JSON.stringify({ numStartups: 3, mcpServers: { other: { type: 'stdio', command: 'keep' }, contribbot: { type: 'stdio', command: 'npx', args: ['-y', 'contribbot-mcp@latest'], env: { KEEP: '1' } } } }))
  const plan = planSetup(claudeOnly(f))
  assert.deepEqual(plan.hosts.map(host => host.id), ['claude-code'])
  assert.equal(plan.configPath, undefined)
  const backups = applySetup(plan)
  const config = readJson(file)
  assert.equal(config.numStartups, 3)
  assert.equal(config.mcpServers.other.command, 'keep')
  assert.deepEqual(config.mcpServers.contribbot, {
    type: 'stdio', command: process.execPath, args: [path.join(f.repo, 'scripts/dev-mcp.mjs')], env: { KEEP: '1' },
  })
  const backup = backups.find(item => item.endsWith('.claude.json'))
  assert.ok(backup.startsWith(path.join(f.home, '.claude', 'contribbot-dev-backups')))
  const links = path.join(f.home, '.claude/skills/contribbot-init')
  assert.equal(fs.realpathSync(links), fs.realpathSync(f.source))
  assert.equal(fs.existsSync(f.destination), false, 'Codex skills are untouched when only Claude Code is selected')
  assert.equal(planSetup(claudeOnly(f)).changed, false)

  applySetup(planRemove(claudeOnly(f)))
  assert.deepEqual(readJson(file), { numStartups: 3, mcpServers: { other: { type: 'stdio', command: 'keep' } } })
  assert.equal(fs.existsSync(links), false)
  assert.equal(planRemove(claudeOnly(f)).changed, false)
})

test('CLAUDE_CONFIG_DIR moves the Claude Code config, skills and backups', t => {
  const f = fixture(t)
  const dir = path.join(f.home, 'claude-config')
  const plan = planSetup({ ...f, env: { CLAUDE_CONFIG_DIR: dir }, hosts: ['claude-code'] })
  assert.deepEqual(plan.configs.map(config => config.configPath), [path.join(dir, '.claude.json')])
  applySetup(plan)
  assert.ok(readJson(path.join(dir, '.claude.json')).mcpServers.contribbot)
  assert.ok(fs.existsSync(path.join(dir, 'skills/contribbot-init/SKILL.md')))
  assert.equal(fs.existsSync(claudeJson(f)), false)
})

test('Claude Code refuses remote entries and enabled plugins, and warns about shadowing entries', t => {
  const f = fixture(t)
  f.write(claudeJson(f), JSON.stringify({ mcpServers: { contribbot: { type: 'http', url: 'http://localhost:9999' } } }))
  assert.throws(() => planSetup(claudeOnly(f)), /remote MCP entry/)
  f.write(claudeJson(f), JSON.stringify({ projects: { '/somewhere': { mcpServers: { contribbot: { command: 'npx' } } } } }))
  f.write(path.join(f.home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'contribbot@contribbot': true } }))
  assert.throws(() => planSetup(claudeOnly(f)), /plugin/)
  f.write(path.join(f.home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'contribbot@contribbot': false } }))
  f.write(path.join(f.repo, '.mcp.json'), '{}')
  const warnings = planSetup(claudeOnly(f)).warnings
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /local-scope contribbot MCP for \/somewhere/)
  assert.match(warnings[1], /\.mcp\.json/)
  f.write(claudeJson(f), '{not json')
  assert.throws(() => planSetup(claudeOnly(f)), /Invalid Claude Code config/)
})

test('Claude Code removal preserves an entry that belongs to another installation', t => {
  const f = fixture(t)
  f.write(claudeJson(f), JSON.stringify({ mcpServers: { contribbot: { type: 'stdio', command: 'node', args: ['/elsewhere/scripts/dev-mcp.mjs'] } } }))
  const plan = planRemove(claudeOnly(f))
  assert.equal(plan.changed, false)
  assert.equal(plan.warnings.length, 1)
})

test('every host in one transaction: a later host failure rolls back the earlier host', t => {
  const f = fixture(t)
  f.skill(f.legacy)
  const codexBefore = fs.readFileSync(f.configPath, 'utf8')
  const plan = planSetup({ ...f, env: {}, hosts: ['all'] })
  assert.deepEqual(plan.hosts.map(host => host.id), ['codex', 'claude-code'])
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === claudeJson(f)) throw new Error('simulated Claude Code write failure')
    return rename(source, destination)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => applySetup(plan), /simulated/) }
  finally { mock.mock.restore(); syncBuiltinESMExports() }
  assert.equal(fs.readFileSync(f.configPath, 'utf8'), codexBefore)
  assert.equal(fs.existsSync(claudeJson(f)), false)
  assert.ok(fs.existsSync(f.legacy))
  assert.equal(fs.existsSync(f.destination), false)
  assert.equal(fs.existsSync(path.join(f.home, '.claude/skills/contribbot-init')), false)
  assert.equal(fs.existsSync(path.join(f.home, '.contribbot-dev-setup.lock')), false)
})

test('hosts sharing one physical skills directory get a single set of links', t => {
  const f = fixture(t)
  fs.mkdirSync(path.join(f.home, '.agents/skills'), { recursive: true })
  fs.mkdirSync(path.join(f.home, '.claude'), { recursive: true })
  fs.symlinkSync(path.join(f.home, '.agents/skills'), path.join(f.home, '.claude/skills'), process.platform === 'win32' ? 'junction' : 'dir')
  const plan = planSetup({ ...f, env: {}, hosts: ['codex', 'claude-code'] })
  assert.equal(plan.links.length, 3)
  applySetup(plan)
  assert.equal(planSetup({ ...f, env: {}, hosts: ['codex', 'claude-code'] }).changed, false)
  assert.equal(planRemove({ ...f, env: {}, hosts: ['all'] }).removals.length, 3)
})

test('command line: checkout and hosts are explicit, defaults keep the previous Codex-only behavior', () => {
  assert.deepEqual(parseArguments([]).hosts, ['codex'])
  const parsed = parseArguments(['--checkout', 'relative/copy', '--host', 'codex', '--host', 'claude-code', '--dry-run'])
  assert.equal(parsed.checkout, path.resolve('relative/copy'))
  assert.deepEqual(parsed.hosts, ['codex', 'claude-code'])
  assert.deepEqual([...parsed.flags], ['--dry-run'])
  for (const argv of [['--checkout'], ['--host', '--dry-run'], ['--checkout', 'a', '--checkout', 'b'], ['--check', '--dry-run'], ['--keep-backups'], ['--unknown']]) {
    assert.throws(() => parseArguments(argv), /Usage/, argv.join(' '))
  }
  assert.throws(() => planSetup({ hosts: ['cursor'] }), /Unknown host "cursor"/)
})

// macOS: the temp folder and /tmp sit behind /var -> /private/var. Started through a linked path,
// the scripts compared an unresolved argv[1] with Node's resolved module URL and silently did nothing.
test('dev-setup and data-reset still run when started through a symlinked folder', t => {
  const { spawnSync } = process.getBuiltinModule('node:child_process')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contribbot-linked-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const scripts = path.join(root, 'scripts')
  fs.symlinkSync(path.dirname(fileURLToPath(import.meta.url)), scripts, process.platform === 'win32' ? 'junction' : 'dir')
  for (const name of ['dev-setup.mjs', 'data-reset.mjs']) {
    const result = spawnSync(process.execPath, [path.join(scripts, name), '--not-a-flag'], { encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`)
    assert.match(result.stderr, /Usage/, name)
  }
})
