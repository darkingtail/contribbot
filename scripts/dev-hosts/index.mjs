// Host registry for dev:setup. Adding a host means adding one module with the same exports:
//   id, label
//   locate({ home, env })               -> { configPath, skillRoot, scanRoots, ... }
//   planRegister({ repo, location, mcp }) -> { configs, warnings }   (throws to refuse)
//   planUnregister({ repo, location })    -> { configs, warnings }
// Each config edit is { configPath, before, after, configChanged, parse, backupDir, backupName }.
import * as claudeCode from './claude-code.mjs'
import * as codex from './codex.mjs'

export const HOSTS = Object.freeze([codex, claudeCode])
export const DEFAULT_HOSTS = Object.freeze([codex.id])

export function selectHosts(ids = DEFAULT_HOSTS) {
  if (ids.includes('all')) return [...HOSTS]
  const selected = [...new Set(ids)].map(id => {
    const host = HOSTS.find(item => item.id === id)
    if (!host) throw new Error(`Unknown host "${id}". Known hosts: ${HOSTS.map(item => item.id).join(', ')}, all.`)
    return host
  })
  if (!selected.length) throw new Error('No host selected.')
  return selected
}
