// Claude Code host: user-scope MCP entry in ~/.claude.json (or $CLAUDE_CONFIG_DIR/.claude.json),
// the file `claude mcp add-json --scope user` writes (checked with Claude Code 2.1.300);
// Skills in ~/.claude/skills (or $CLAUDE_CONFIG_DIR/skills).
//
// The file is edited directly, like the Codex TOML, so one transaction covers every host:
// planned from a snapshot, refused if the file changed since, backed up, verified, rolled back.
// Claude Code rewrites this file while it runs; close it before setup to avoid a refusal.
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { read, refuseLinkedConfig, stat } from './shared.mjs'

export const id = 'claude-code'
export const label = 'Claude Code'

export function locate({ home, env }) {
  const configDir = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'))
  const skillRoot = path.join(configDir, 'skills')
  return {
    configDir,
    configPath: env.CLAUDE_CONFIG_DIR ? path.join(configDir, '.claude.json') : path.join(home, '.claude.json'),
    settingsPath: path.join(configDir, 'settings.json'),
    skillRoot,
    scanRoots: [skillRoot],
  }
}

function parse(text) {
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.')
  return value
}

function load(configPath) {
  refuseLinkedConfig(configPath)
  const before = read(configPath)
  if (before === null) return { before, config: {} }
  try { return { before, config: parse(before) } }
  catch (error) { throw new Error(`Invalid Claude Code config ${configPath}: ${error.message}`) }
}

function serialize(configPath, next) {
  const after = `${JSON.stringify(next, null, 2)}\n`
  if (!isDeepStrictEqual(parse(after), next)) throw new Error(`JSON round-trip changed configuration values: ${configPath}`)
  return after
}

const edit = (location, fields) => ({
  configPath: location.configPath, parse, backupDir: location.configDir, backupName: '.claude.json', ...fields,
})

const bootstrapArgs = repo => [path.join(repo, 'scripts/dev-mcp.mjs')]

export function planRegister({ repo, location, mcp }) {
  const { before, config } = load(location.configPath)
  const entry = config.mcpServers?.contribbot || {}
  if ('url' in entry || (entry.type !== undefined && entry.type !== 'stdio')) {
    throw new Error(`contribbot is a remote MCP entry in ${location.configPath}; refusing to replace it automatically.`)
  }
  const warnings = []
  const settings = read(location.settingsPath)
  if (settings !== null) {
    let enabled
    try { enabled = parse(settings).enabledPlugins }
    catch (error) { throw new Error(`Invalid Claude Code settings ${location.settingsPath}: ${error.message}`) }
    for (const [name, value] of Object.entries(enabled || {})) {
      if (name.toLowerCase().includes('contribbot') && value) {
        throw new Error(`Enabled contribbot plugin (${name}) in ${location.settingsPath} may duplicate the dev runtime. Disable it first.`)
      }
    }
  }
  // Local scope beats user scope inside that directory; never rewrite it, only point it out.
  for (const [directory, project] of Object.entries(config.projects || {})) {
    if (project?.mcpServers?.contribbot) {
      warnings.push(`Claude Code has a local-scope contribbot MCP for ${directory}; it overrides this registration there. Remove it with "claude mcp remove --scope local contribbot" in that directory.`)
    }
  }
  const projectFile = path.join(repo, '.mcp.json')
  if (stat(projectFile)) warnings.push(`${projectFile} exists; Claude Code may offer its project-scope servers when run in the checkout.`)

  const desired = { ...entry, type: 'stdio', command: mcp.command, args: mcp.args }
  const configChanged = !isDeepStrictEqual(entry, desired)
  const after = configChanged
    ? serialize(location.configPath, { ...config, mcpServers: { ...config.mcpServers, contribbot: desired } })
    : before
  return { configs: [edit(location, { before, after, configChanged, managed: true })], warnings }
}

export function planUnregister({ repo, location }) {
  const { before, config } = load(location.configPath)
  const entry = config.mcpServers?.contribbot
  if (!entry) return { configs: [], warnings: [] }
  const owned = (entry.type === undefined || entry.type === 'stdio') && !('url' in entry)
    && Array.isArray(entry.args) && entry.args.length === 1 && typeof entry.args[0] === 'string'
    && path.isAbsolute(entry.args[0]) && path.resolve(entry.args[0]) === bootstrapArgs(repo)[0]
  if (!owned) return { configs: [], warnings: [`Preserved MCP not pointing to this checkout: ${location.configPath}`] }
  const next = { ...config, mcpServers: { ...config.mcpServers } }
  delete next.mcpServers.contribbot
  return { configs: [edit(location, { before, after: serialize(location.configPath, next), configChanged: true })], warnings: [] }
}
