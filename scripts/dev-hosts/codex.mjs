// Codex host: MCP entry in $CODEX_HOME/config.toml (plus an existing repository override in
// <checkout>/.codex/config.toml); Skills in ~/.agents/skills, with copies also looked for in
// the legacy $CODEX_HOME/skills.
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'smol-toml'
import { read, refuseLinkedConfig, stat } from './shared.mjs'

export const id = 'codex'
export const label = 'Codex'

export function locate({ home, env }) {
  const codexHome = path.resolve(env.CODEX_HOME || path.join(home, '.codex'))
  const skillRoot = path.join(home, '.agents', 'skills')
  return {
    codexHome,
    configPath: path.join(codexHome, 'config.toml'),
    skillRoot,
    scanRoots: [skillRoot, path.join(codexHome, 'skills')],
  }
}

const edit = (configPath, fields) => ({
  configPath, parse, backupDir: path.dirname(configPath), backupName: 'config.toml', ...fields,
})

function prepareConfig(configPath, mcp, onlyExisting = false) {
  refuseLinkedConfig(configPath)
  const before = read(configPath)
  const config = before === null ? {} : parse(before)
  if (onlyExisting && !config.mcp_servers?.contribbot) {
    return edit(configPath, { config, before, after: before, configChanged: false, managed: false })
  }
  const entry = config.mcp_servers?.contribbot || {}
  if ('url' in entry) throw new Error('contribbot is an HTTP MCP entry; refusing to replace it automatically.')
  const desired = { ...entry, command: mcp.command, args: mcp.args, enabled: true }
  const configChanged = !isDeepStrictEqual(entry, desired)
  const next = { ...config, mcp_servers: { ...config.mcp_servers, contribbot: desired } }
  const after = configChanged ? stringify(next) : before
  if (!isDeepStrictEqual(parse(after), next)) throw new Error('TOML round-trip changed configuration values.')
  return edit(configPath, { config, before, after, configChanged, managed: true })
}

export function planRegister({ repo, location, mcp }) {
  // Validate semantic preservation before touching the user's configuration.
  const globalConfig = prepareConfig(location.configPath, mcp)
  const localPath = path.join(repo, '.codex', 'config.toml')
  const localConfig = localPath === location.configPath ? null : prepareConfig(localPath, mcp, true)
  const layers = [globalConfig, localConfig].filter(Boolean)
  const warnings = []
  for (const { config, configPath: file } of layers) {
    for (const [name, plugin] of Object.entries(config.plugins || {})) {
      if (name.toLowerCase().includes('contribbot') && plugin.enabled !== false) {
        throw new Error(`Enabled contribbot plugin (${name}) in ${file} may duplicate the dev runtime. Disable it first.`)
      }
    }
    if (config.skills) warnings.push(`Existing [skills] settings in ${file} are preserved; check for disabled or separately registered contribbot skills.`)
  }
  return { configs: layers.filter(item => item.managed), warnings }
}

export function planUnregister({ repo, location }) {
  const configs = []
  const warnings = []
  const expectedArgs = [
    path.join(repo, 'packages/mcp/node_modules/tsx/dist/cli.mjs'),
    path.join(repo, 'packages/mcp/src/mcp/index.ts'),
  ]
  for (const configPath of new Set([location.configPath, path.join(repo, '.codex/config.toml')])) {
    if (stat(configPath)?.isSymbolicLink()) throw new Error(`Config is a symlink: ${configPath}`)
    const before = read(configPath)
    if (before === null) continue
    const config = parse(before)
    const entry = config.mcp_servers?.contribbot
    if (!entry) continue
    const paths = entry.args?.[0] === '--conditions=contribbot-source' ? entry.args.slice(1) : entry.args
    const ownsPaths = expected => Array.isArray(paths) && paths.length === expected.length
      && paths.every((arg, index) => typeof arg === 'string' && path.isAbsolute(arg)
        && path.resolve(arg) === expected[index])
    const bootstrap = Array.isArray(entry.args) && entry.args.length === 1
      && ownsPaths([path.join(repo, 'scripts/dev-mcp.mjs')])
    if (entry.url || (!bootstrap && !ownsPaths(expectedArgs))) {
      warnings.push(`Preserved MCP not pointing to this checkout: ${configPath}`)
      continue
    }
    const next = { ...config, mcp_servers: { ...config.mcp_servers } }
    delete next.mcp_servers.contribbot
    if (!Object.keys(next.mcp_servers).length) delete next.mcp_servers
    const after = stringify(next)
    if (!isDeepStrictEqual(parse(after), next)) throw new Error('TOML round-trip changed configuration values.')
    configs.push(edit(configPath, { before, after, configChanged: true }))
  }
  return { configs, warnings }
}
