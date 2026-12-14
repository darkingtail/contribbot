import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { spawnSync } from 'node:child_process'
import { parse as parseYaml } from 'yaml'
import { DEFAULT_HOSTS, HOSTS, selectHosts } from './dev-hosts/index.mjs'
import { read, stat } from './dev-hosts/shared.mjs'

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function skillName(directory) {
  const content = read(path.join(directory, 'SKILL.md'))
  const match = content?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  return match ? parseYaml(match[1])?.name : undefined
}

function linkedTo(destination, source) {
  if (!stat(destination)?.isSymbolicLink()) return false
  try { return fs.realpathSync(destination) === fs.realpathSync(source) }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

function skillSnapshot(directory) {
  const info = stat(directory)
  if (!info) return null
  return JSON.stringify({
    parent: fs.realpathSync(path.dirname(directory)),
    device: info.dev, inode: info.ino, mode: info.mode, modified: info.mtimeMs,
    link: info.isSymbolicLink() ? fs.readlinkSync(directory) : null,
    content: read(path.join(directory, 'SKILL.md')),
  })
}

function physical(directory) {
  try { return fs.realpathSync(directory) }
  catch (error) { if (error.code === 'ENOENT') return path.resolve(directory); throw error }
}

/** The checkout every registration points at: this script's own, or `--checkout <dir>` (a usage copy). */
export function assertCheckout(repo) {
  let name
  try { name = JSON.parse(read(path.join(repo, 'package.json')) ?? 'null')?.name }
  catch { name = undefined }
  if (name !== 'contribbot') throw new Error(`Not a contribbot source checkout: ${repo}`)
}

/** Commit and cleanliness of the checkout, so a trial can record exactly which version is in use. */
export function describeCheckout(repo) {
  const git = args => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, shell: false })
  const head = git(['rev-parse', '--verify', 'HEAD'])
  if (head.error || head.status !== 0) return null
  const status = git(['status', '--porcelain'])
  const changes = status.status === 0 ? status.stdout.split('\n').filter(Boolean).length : null
  return { commit: head.stdout.trim(), changes }
}

// Tests and callers may pass codexHome directly; it stands for $CODEX_HOME.
function hostTargets({ home, env, codexHome, hosts }) {
  const environment = codexHome ? { ...env, CODEX_HOME: path.resolve(codexHome) } : env
  return selectHosts(hosts).map(host => ({ host, location: host.locate({ home, env: environment }) }))
}

// Hosts that share one physical Skills directory (for example a linked ~/.claude/skills) get one set of links.
function skillRoots(targets) {
  const roots = new Map()
  for (const { location } of targets) {
    const key = physical(location.skillRoot)
    const root = roots.get(key)
    if (root) root.scanRoots.push(...location.scanRoots)
    else roots.set(key, { skillRoot: location.skillRoot, scanRoots: [...location.scanRoots] })
  }
  return [...roots.values()]
}

function codexFields(targets) {
  const codex = targets.find(target => target.host.id === 'codex')
  return codex ? { codexHome: codex.location.codexHome, configPath: codex.location.configPath } : {}
}

export function planSetup({
  repo = repository,
  home = os.homedir(),
  env = process.env,
  codexHome,
  hosts = DEFAULT_HOSTS,
} = {}) {
  repo = path.resolve(repo)
  home = path.resolve(home)
  assertCheckout(repo)
  const args = [path.join(repo, 'scripts/dev-mcp.mjs')]
  const sourceLaunch = path.join(repo, 'scripts/source-launch.mjs')
  const sourceFiles = [
    ...args,
    sourceLaunch,
    path.join(repo, 'packages', 'mcp', 'node_modules', 'tsx', 'package.json'),
    path.join(repo, 'packages', 'mcp', 'src', 'mcp', 'index.ts'),
  ]
  for (const file of sourceFiles) {
    if (!stat(file)?.isFile()) throw new Error(`Missing ${file}. Run pnpm install first.`)
  }
  const launcher = path.join(repo, 'skills/todo/scripts/contribbot-exec.mjs')
  const entry = path.join(repo, 'packages/mcp/src/cli/execution.ts')
  // Do not import the helper here: removal must work even if its source is missing.
  for (const file of [launcher, entry, path.join(repo, 'packages/mcp/tsconfig.json'), path.join(repo, 'scripts/source-condition.mjs'), sourceLaunch]) {
    if (!stat(file)?.isFile()) throw new Error(`Missing execution helper file: ${file}. Restore the current source checkout.`)
  }
  const execution = { mode: 'source', launcher, entry }
  const runner = {
    mode: 'source',
    launcher: path.join(repo, 'skills/consult/scripts/contribbot-run.mjs'),
    entry: path.join(repo, 'packages/runner/src/cli.ts'),
  }
  for (const file of [runner.launcher, runner.entry, path.join(repo, 'packages/runner/tsconfig.json'), sourceLaunch]) {
    if (!stat(file)?.isFile()) throw new Error(`Missing Runner helper file: ${file}. Restore the current source checkout.`)
  }
  const mcp = { command: process.execPath, args }
  // Every host validates and prepares its configuration before anything is touched.
  const targets = hostTargets({ home, env, codexHome, hosts })
  const hostPlans = targets.map(({ host, location }) => host.planRegister({ repo, location, mcp }))
  const configs = hostPlans.flatMap(plan => plan.configs)
  const warnings = hostPlans.flatMap(plan => plan.warnings)

  const sources = fs.readdirSync(path.join(repo, 'skills'), { withFileTypes: true })
    .filter(item => item.isDirectory())
    .map(item => {
      const source = path.join(repo, 'skills', item.name)
      const name = skillName(source)
      if (name !== `contribbot:${item.name}`) throw new Error(`Unexpected skill identity: ${source}`)
      return { source, name, directory: `contribbot-${item.name}` }
    })
  if (!sources.length) throw new Error('No source skills found.')

  const roots = skillRoots(targets)
  execution.installed = path.join(roots[0].skillRoot, 'contribbot-todo/scripts/contribbot-exec.mjs')
  runner.installed = path.join(roots[0].skillRoot, 'contribbot-consult/scripts/contribbot-run.mjs')
  const skills = []
  const moves = new Set()
  const links = []
  const scannedRoots = new Set()
  for (const root of roots) {
    const rootSkills = sources.map(({ source, name, directory }) => ({ source, name, destination: path.join(root.skillRoot, directory) }))
    skills.push(...rootSkills)
    for (const skill of rootSkills) {
      if (!linkedTo(skill.destination, skill.source)) {
        if (stat(skill.destination)) {
          if (skillName(skill.destination) !== skill.name) {
            throw new Error(`Unrelated or unreadable skill at ${skill.destination}; leaving it untouched.`)
          }
          moves.add(skill.destination)
        }
        links.push(skill)
      }
    }
    // Discover copies by frontmatter identity, not generic directory names like "init".
    const known = new Map(rootSkills.map(skill => [skill.name, skill]))
    for (const scanRoot of new Set(root.scanRoots)) {
      if (!stat(scanRoot)) continue
      const physicalRoot = fs.realpathSync(scanRoot)
      if (scannedRoots.has(physicalRoot)) continue
      scannedRoots.add(physicalRoot)
      for (const item of fs.readdirSync(scanRoot, { withFileTypes: true })) {
        if (item.name.startsWith('.') || (!item.isDirectory() && !item.isSymbolicLink())) continue
        const directory = path.join(scanRoot, item.name)
        let name
        try { name = skillName(directory) }
        catch { continue } // An unrelated malformed skill must not be modified.
        const skill = known.get(name)
        if (skill && directory !== skill.destination) moves.add(directory)
      }
    }
  }
  for (const directory of moves) {
    // Moving a real source directory would destroy the very skill being installed.
    if (!stat(directory)?.isSymbolicLink()) {
      const real = fs.realpathSync(directory)
      const relative = path.relative(real, repo)
      const insideRepo = path.relative(repo, real)
      if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
        || (!insideRepo.startsWith('..') && !path.isAbsolute(insideRepo))) {
        throw new Error(`Refusing to move source directory: ${directory}`)
      }
    }
  }
  return {
    repo, home, hosts: targets.map(target => target.host), ...codexFields(targets),
    skills, configs, execution, runner, mcp,
    moves: [...moves], links, warnings,
    snapshots: new Map([...moves].map(directory => [directory, skillSnapshot(directory)])),
    changed: configs.some(item => item.configChanged) || moves.size > 0 || links.length > 0,
  }
}

export function probeMcp(mcp, { cwd = process.cwd(), timeout = 15_000, env = process.env } = {}) {
  const child = spawnSync(mcp.command, mcp.args, {
    cwd, windowsHide: true, shell: false, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024,
    env: { ...env, GITHUB_TOKEN: 'contribbot-startup-probe-no-network', CONTRIBBOT_QUIET: '1' },
    input: JSON.stringify({
      jsonrpc: '2.0', id: 'dev-setup', method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'contribbot-dev-check', version: '1' } },
    }) + '\n',
  })
  if (child.error || child.signal || child.status !== 0) {
    throw new Error(`MCP startup failed: ${child.error?.message || child.stderr || `exit ${child.status}, signal ${child.signal}`}`)
  }
  let messages
  try {
    if (!child.stdout.startsWith('{')) throw new Error('Unexpected stdout before JSON-RPC.')
    messages = child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  }
  catch { throw new Error('MCP returned invalid JSON-RPC startup output.') }
  const response = messages.find(message => message.id === 'dev-setup')
  if (response?.jsonrpc !== '2.0' || response.error || response.result?.serverInfo?.name !== 'contribbot'
    || typeof response.result.protocolVersion !== 'string' || !response.result.capabilities?.tools) {
    throw new Error('MCP returned an incompatible initialize response.')
  }
  return response.result
}

export function probeExecution(execution, { cwd = process.cwd(), timeout = 15_000 } = {}) {
  const child = spawnSync(process.execPath, [execution.launcher, 'check', '--schema'], {
    cwd, windowsHide: true, shell: false, encoding: 'utf8',
    input: '', timeout, maxBuffer: 1024 * 1024,
  })
  if (child.error || child.signal || child.status !== 0) {
    throw new Error(`Execution helper startup failed: ${child.error?.message || child.stderr || child.stdout || `exit ${child.status}, signal ${child.signal}`}`)
  }
  let schema
  try { schema = JSON.parse(child.stdout) }
  catch { throw new Error('Execution helper returned invalid discovery JSON.') }
  if (schema.type !== 'object' || schema['x-contribbot']?.action !== 'check'
    || schema['x-contribbot']?.validation !== 'structure-only'
    || !schema.required?.includes('acceptance_id')) {
    throw new Error('Execution helper returned an incompatible check schema.')
  }
  return schema
}

export function probeRunner(runner, { cwd = process.cwd(), timeout = 15_000 } = {}) {
  const child = spawnSync(process.execPath, [runner.launcher, '--schema'], {
    cwd, windowsHide: true, shell: false, encoding: 'utf8',
    input: '', timeout, maxBuffer: 1024 * 1024,
  })
  if (child.error || child.signal || child.status !== 0) {
    throw new Error(`Runner helper startup failed: ${child.error?.message || child.stderr || child.stdout || `exit ${child.status}, signal ${child.signal}`}`)
  }
  let schema
  try { schema = JSON.parse(child.stdout) }
  catch { throw new Error('Runner helper returned invalid discovery JSON.') }
  if (schema.schema_version !== 1 || schema.kind !== 'contribbot-runner'
    || !['provider inspect', 'consult start', 'consult recover', 'consult observe', 'consult reconcile']
      .every(command => schema.commands?.includes(command))) {
    throw new Error('Runner helper returned an incompatible discovery schema.')
  }
  return schema
}

export function planRemove({
  repo = repository,
  home = os.homedir(),
  env = process.env,
  codexHome,
  hosts = DEFAULT_HOSTS,
} = {}) {
  repo = path.resolve(repo)
  home = path.resolve(home)
  const targets = hostTargets({ home, env, codexHome, hosts })
  const configs = []
  const warnings = []
  for (const { host, location } of targets) {
    const plan = host.planUnregister({ repo, location })
    configs.push(...plan.configs)
    warnings.push(...plan.warnings)
  }
  const removals = []
  for (const { skillRoot: root } of skillRoots(targets)) {
    if (!stat(root)) continue
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      if (!item.name.startsWith('contribbot-')) continue
      const destination = path.join(root, item.name)
      const source = path.join(repo, 'skills', item.name.slice('contribbot-'.length))
      // Read the link itself so uninstall also works after a source skill is deleted.
      if (stat(destination)?.isSymbolicLink()
        && path.resolve(path.dirname(destination), fs.readlinkSync(destination)) === source) {
        removals.push({ destination, source })
      }
      else warnings.push(`Preserved skill not linked to this checkout: ${destination}`)
    }
  }
  return {
    repo, home, hosts: targets.map(target => target.host), ...codexFields(targets),
    configs, warnings, removals, moves: [], links: [],
    snapshots: new Map(),
    removalSnapshots: new Map(removals.map(({ destination }) => {
      const info = fs.lstatSync(destination)
      return [destination, { inode: info.ino, device: info.dev, target: fs.readlinkSync(destination) }]
    })),
    changed: configs.length > 0 || removals.length > 0,
  }
}

export function applySetup(plan) {
  if (!plan.changed) return []
  // One lock for every host, so two setups never interleave across Codex and Claude Code files.
  fs.mkdirSync(plan.home, { recursive: true })
  const lock = path.join(plan.home, '.contribbot-dev-setup.lock')
  const lockFd = fs.openSync(lock, 'wx', 0o600)
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`
  const undo = []
  const backups = []
  const configBackups = []
  const tempFiles = new Set()
  const writeConfig = (configPath, content) => {
    const temp = `${configPath}.${id}.tmp`
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    tempFiles.add(temp)
    fs.renameSync(temp, configPath)
    tempFiles.delete(temp)
  }
  const assertUnchanged = (directory) => {
    if (skillSnapshot(directory) !== plan.snapshots.get(directory)) {
      throw new Error(`Skill changed since planning; rerun setup: ${directory}`)
    }
  }
  try {
    for (const config of plan.configs) {
      if (read(config.configPath) !== config.before) throw new Error('Config changed since planning; rerun setup.')
    }
    for (const directory of plan.moves) assertUnchanged(directory)
    for (const config of plan.configs) {
      if (config.configChanged && config.before !== null) {
        const backup = path.join(config.backupDir, 'contribbot-dev-backups', id, config.backupName)
        fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 })
        fs.writeFileSync(backup, config.before, { flag: 'wx', mode: 0o600 })
        backups.push(backup)
        configBackups.push({ backup, before: config.before })
      }
    }
    for (const directory of plan.moves) {
      // Keep each backup on the same volume as the directory being renamed.
      assertUnchanged(directory)
      const physicalRoot = fs.realpathSync(path.dirname(directory))
      if (path.dirname(physicalRoot) === physicalRoot) throw new Error(`Cannot back up a skills root at a volume root: ${physicalRoot}`)
      const backup = path.join(path.dirname(physicalRoot), 'contribbot-dev-backups', id, path.basename(directory))
      fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 })
      if (stat(backup)) throw new Error(`Backup collision: ${backup}`)
      fs.renameSync(directory, backup)
      undo.push(() => {
        if (stat(directory)) throw new Error(`Recovery destination already exists: ${directory}`)
        fs.renameSync(backup, directory)
      })
      backups.push(backup)
    }
    for (const { source, destination } of plan.links) {
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.symlinkSync(source, destination, process.platform === 'win32' ? 'junction' : 'dir')
      undo.push(() => {
        if (!linkedTo(destination, source)) throw new Error(`Recovery link changed: ${destination}`)
        fs.unlinkSync(destination)
      })
      if (!linkedTo(destination, source)) throw new Error(`Link verification failed: ${destination}`)
    }
    for (const { source, destination } of plan.removals || []) {
      const info = stat(destination)
      const expected = plan.removalSnapshots.get(destination)
      if (!info?.isSymbolicLink() || info.ino !== expected.inode || info.dev !== expected.device
        || fs.readlinkSync(destination) !== expected.target) {
        throw new Error(`Removal link changed since planning: ${destination}`)
      }
      fs.unlinkSync(destination)
      undo.push(() => {
        if (stat(destination)) throw new Error(`Recovery destination already exists: ${destination}`)
        fs.symlinkSync(source, destination, process.platform === 'win32' ? 'junction' : 'dir')
      })
    }
    for (const config of plan.configs.filter(item => item.configChanged)) {
      if (read(config.configPath) !== config.before) throw new Error('Config changed during setup; refusing to overwrite it.')
      writeConfig(config.configPath, config.after)
      undo.push(() => {
        if (read(config.configPath) !== config.after) throw new Error(`Recovery config changed: ${config.configPath}`)
        if (config.before === null) fs.unlinkSync(config.configPath)
        else writeConfig(config.configPath, config.before)
      })
    }
    // Verify all postimages before treating the transaction as successful.
    for (const config of plan.configs) {
      const actual = read(config.configPath)
      if (actual !== config.after || !isDeepStrictEqual(config.parse(actual), config.parse(config.after))) {
        throw new Error(`Config verification failed: ${config.configPath}`)
      }
    }
    for (const { destination } of plan.removals || []) {
      if (stat(destination)) throw new Error(`Removal verification failed: ${destination}`)
    }
    // Cleanup is after verification. Cleanup failures do not undo a successful removal.
    if (plan.cleanupConfigBackups) {
      for (const { backup, before } of configBackups) {
        try {
          if (read(backup) !== before) throw new Error('Backup changed; preserved')
          fs.unlinkSync(backup)
          backups.splice(backups.indexOf(backup), 1)
        }
        catch { console.warn(`Removal verified; could not clean config backup: ${backup}`) }
      }
    }
    return backups
  }
  catch (error) {
    const failures = []
    for (const rollback of undo.reverse()) {
      try { rollback() }
      catch (failure) { failures.push(failure.message) }
    }
    if (failures.length) throw new AggregateError([error], `Setup failed; manual recovery needed: ${failures.join('; ')}. Backups: ${backups.join(', ')}`)
    throw error
  }
  finally {
    for (const temp of tempFiles) if (stat(temp)) fs.unlinkSync(temp)
    fs.closeSync(lockFd)
    fs.unlinkSync(lock)
  }
}

const USAGE = 'Usage: node scripts/dev-setup.mjs [--checkout <dir>] [--host <id>]... '
  + '[--check | --dry-run | --remove [--dry-run] [--keep-backups]]\n'
  + `Hosts: ${HOSTS.map(host => host.id).join(', ')}, all (default: ${DEFAULT_HOSTS.join(', ')}). `
  + 'Pass the same --host values to --check and --remove that setup used.'

export function parseArguments(argv) {
  const flags = new Set()
  const hosts = []
  let checkout
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--checkout' || argument === '--host') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw new Error(USAGE)
      if (argument === '--host') hosts.push(value)
      else if (checkout !== undefined) throw new Error(USAGE)
      else checkout = path.resolve(value)
    }
    else if (['--check', '--dry-run', '--remove', '--keep-backups'].includes(argument) && !flags.has(argument)) {
      flags.add(argument)
    }
    else throw new Error(USAGE)
  }
  if ((flags.has('--check') && flags.size > 1) || (flags.has('--keep-backups') && !flags.has('--remove'))) {
    throw new Error(USAGE)
  }
  return { flags, hosts: hosts.length ? hosts : DEFAULT_HOSTS, checkout }
}

function main() {
  const { flags, hosts, checkout } = parseArguments(process.argv.slice(2))
  const removing = flags.has('--remove')
  const options = { hosts, ...(checkout ? { repo: checkout } : {}) }
  const plan = removing ? planRemove(options) : planSetup(options)
  plan.cleanupConfigBackups = removing && !flags.has('--keep-backups')
  const labels = plan.hosts.map(host => host.label).join(', ')
  console.log(`Repository: ${plan.repo}`)
  const version = describeCheckout(plan.repo)
  if (!version) console.log('Checkout: not a Git checkout; the version in use cannot be recorded.')
  else if (version.changes === 0) console.log(`Checkout: ${version.commit} (clean)`)
  else console.warn(`Warning: checkout ${version.commit} has ${version.changes ?? 'unknown'} uncommitted change(s); the version in use is not pinned to that commit.`)
  console.log(`Hosts: ${labels}`)
  for (const config of plan.configs) console.log(`MCP: ${removing ? 'REMOVE contribbot' : config.configChanged ? 'UPDATE' : 'OK'} ${config.configPath}`)
  for (const skill of plan.skills || []) {
    console.log(`Skill: ${plan.links.includes(skill) ? 'LINK' : 'OK'} ${skill.destination} -> ${skill.source}`)
  }
  for (const directory of plan.moves) console.log(`Back up old skill: ${directory}`)
  for (const { destination } of plan.removals || []) console.log(`Unlink skill: ${destination}`)
  for (const warning of plan.warnings) console.warn(`Warning: ${warning}`)
  if (plan.execution) console.log(`Execution helper: SOURCE ${plan.execution.installed} -> ${plan.execution.entry}`)
  if (plan.runner) console.log(`Runner helper: SOURCE ${plan.runner.installed} -> ${plan.runner.entry}`)
  if (!removing && !flags.has('--dry-run')) {
    probeExecution(plan.execution)
    probeRunner(plan.runner)
    probeMcp(plan.mcp)
    console.log('Execution helper: startup/schema OK (not task acceptance or live MCP freshness).')
    console.log('Runner helper: startup/schema OK (not an advisor invocation or task acceptance).')
    console.log('MCP: source initialize OK (no GitHub auth verification, network request or runtime activation).')
  }
  if (flags.has('--check')) {
    console.log(plan.changed ? 'Out of date. Run pnpm dev:setup.' : 'MCP/Skill paths point to source; Todo and Runner source helpers start successfully.')
    process.exitCode = plan.changed ? 1 : 0
    return
  }
  if (flags.has('--dry-run')) return
  if (plan.configs.some(item => item.configChanged)) console.log('Config formatting/comments will be normalized; original configs are backed up.')
  for (const backup of applySetup(plan)) console.log(`Backup: ${backup}`)
  if (removing) {
    console.log('Removal verified. Only matching development entries and links were removed; other installs were preserved.')
    console.log(plan.cleanupConfigBackups ? 'Config backup cleanup attempted after verification; any retained paths are listed above. Historical backups are untouched.' : 'Config backups retained.')
    console.log(`Restart ${labels} to unload the removed development runtime.`)
    return
  }
  console.log(`Ready. Reconnect MCP or restart ${labels} to load source changes in existing sessions.`)
}

// Node resolves symlinks for the main module, so compare resolved paths: started through a linked
// folder (macOS /var, /tmp), a plain path.resolve never matches and the script silently did nothing.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
