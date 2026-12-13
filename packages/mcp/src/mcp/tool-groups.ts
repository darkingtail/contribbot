// MCP tool groups (docs/plans/2026-12-05-tool-layering-design.md §3–5, phases T1 and T3).
// Every registered tool belongs to exactly one group; a tool missing from this table fails startup.
// The selection is read once at startup from CONTRIBBOT_TOOL_GROUPS and ~/.contribbot/settings.yaml.
import * as fs from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { projectDataRoot } from 'contribbot-core/repository/ref'

export const TOOL_GROUPS = {
  project: ['project_init', 'project_list', 'project_lifecycle', 'repo_config', 'parent_refresh', 'repo_info', 'project_guidance'],
  todo: ['todo_list', 'todo_add', 'todo_activate', 'todo_detail', 'todo_update', 'todo_progress', 'todo_done', 'todo_cancel', 'todo_archive', 'todo_maintain'],
  execution: ['todo_context', 'todo_plan', 'todo_operation', 'todo_control'],
  upstream: ['upstream_daily', 'upstream_daily_act', 'upstream_daily_skip_noise', 'upstream_sync_check', 'upstream_list', 'upstream_update', 'upstream_compact'],
  delivery: ['todo_claim', 'issue_create', 'issue_close', 'pr_create', 'sync_fork'],
  github: ['project_dashboard', 'issue_list', 'issue_detail', 'pr_list', 'pr_summary', 'pr_update', 'pr_review_comments', 'pr_review_reply', 'comment_create', 'actions_status', 'security_overview', 'commit_detail', 'compare_refs', 'discussion_list', 'discussion_detail', 'contribution_stats'],
  knowledge: ['knowledge_write', 'knowledge_propose_update', 'knowledge_proposals', 'knowledge_apply_update', 'knowledge_reject_update', 'knowledge_rollback_update'],
  consult: ['consult_prepare', 'consult_request', 'consult_status', 'consult_read', 'consult_control', 'consult_decide', 'consult_purge_raw'],
  patrol: ['patrol_record', 'patrol_run_get'],
  bounty: ['bounty_create', 'bounty_list', 'bounty_detail', 'bounty_claim', 'bounty_link_pr', 'bounty_mark_ready', 'bounty_settle'],
} as const satisfies Record<string, readonly string[]>

export type ToolGroup = keyof typeof TOOL_GROUPS
export const GROUP_NAMES = Object.keys(TOOL_GROUPS) as ToolGroup[]

/**
 * Tool names removed by the T3 merge, with their replacement. Kept so tests can check that no
 * instruction, skill or tool output still tells the host to call them.
 */
export const MERGED_TOOLS: Readonly<Record<string, string>> = {
  project_status: 'project_lifecycle(action=status)',
  project_archive: 'project_lifecycle(action=archive)',
  project_restore: 'project_lifecycle(action=restore)',
  todo_restore: 'todo_maintain(action=restore)',
  todo_reopen: 'todo_maintain(action=reopen)',
  todo_delete: 'todo_maintain(action=delete)',
  todo_compact: 'todo_maintain(action=compact)',
  todo_resume: 'todo_context(mode=resume)',
  todo_check: 'todo_context(mode=check)',
  upstream_detail: 'upstream_list(version, upstream_repo)',
  sync_history: 'upstream_sync_check(history=true)',
  consult_start: 'contribbot-run provider inspect, consult_prepare, consult_request, contribbot-run consult start',
}

/** Always registered, outside every group: reports the selection and how to change it. */
export const SELF_CHECK_TOOL = 'contribbot_tools'

export const PROFILES = {
  main: ['project', 'todo', 'execution', 'upstream', 'delivery'],
  full: GROUP_NAMES,
  patrol: ['project', 'todo', 'upstream', 'github', 'knowledge', 'patrol'],
} as const satisfies Record<string, readonly ToolGroup[]>

export type ToolProfile = keyof typeof PROFILES
export const DEFAULT_PROFILE: ToolProfile = 'main'
export const TOOL_GROUPS_ENV = 'CONTRIBBOT_TOOL_GROUPS'

export interface ToolSelection {
  profile: ToolProfile
  enabled: ReadonlySet<ToolGroup>
  /** Where the selection came from, for contribbot_tools and startup errors. */
  sources: string[]
}

const GROUP_OF = new Map<string, ToolGroup>(
  GROUP_NAMES.flatMap(group => TOOL_GROUPS[group].map(tool => [tool, group] as const)),
)

export function groupOfTool(name: string): ToolGroup | undefined {
  return GROUP_OF.get(name)
}

export const ALL_TOOL_NAMES: readonly string[] = [...GROUP_OF.keys()]

function isGroup(name: string): name is ToolGroup {
  return Object.hasOwn(TOOL_GROUPS, name)
}

function isProfile(name: string): name is ToolProfile {
  return Object.hasOwn(PROFILES, name)
}

function checkGroup(name: string, source: string): ToolGroup {
  if (!isGroup(name)) {
    throw new Error(`Unknown tool group "${name}" in ${source}. Known groups: ${GROUP_NAMES.join(', ')}.`)
  }
  return name
}

function checkProfile(name: string, source: string): ToolProfile {
  if (!isProfile(name)) {
    throw new Error(`Unknown tool profile "${name}" in ${source}. Known profiles: ${Object.keys(PROFILES).join(', ')}.`)
  }
  return name
}

export interface SettingsTools {
  profile?: string
  enable?: string[]
  disable?: string[]
}

/** Read `tools` from settings.yaml. Missing file or section: undefined. Malformed: throws. */
export function readSettingsTools(file: string): SettingsTools | undefined {
  let text: string
  try { text = fs.readFileSync(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const value = parse(text) as unknown
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file}: expected a mapping.`)
  const tools = (value as Record<string, unknown>).tools
  if (tools === undefined || tools === null) return undefined
  if (typeof tools !== 'object' || Array.isArray(tools)) throw new Error(`${file}: "tools" must be a mapping.`)
  const { profile, enable, disable, ...rest } = tools as Record<string, unknown>
  const unknownKeys = Object.keys(rest)
  if (unknownKeys.length) throw new Error(`${file}: unknown key(s) under "tools": ${unknownKeys.join(', ')}.`)
  const list = (key: string, item: unknown): string[] | undefined => {
    if (item === undefined || item === null) return undefined
    if (!Array.isArray(item) || item.some(entry => typeof entry !== 'string')) throw new Error(`${file}: "tools.${key}" must be a list of group names.`)
    return item as string[]
  }
  if (profile !== undefined && profile !== null && typeof profile !== 'string') throw new Error(`${file}: "tools.profile" must be a string.`)
  return { profile: (profile ?? undefined) as string | undefined, enable: list('enable', enable), disable: list('disable', disable) }
}

export function settingsPath(root?: string): string {
  return join(projectDataRoot(root), 'settings.yaml')
}

/**
 * Resolve the enabled groups.
 *
 * settings.yaml `tools.profile` (default main), then `tools.enable`, then `tools.disable`.
 * CONTRIBBOT_TOOL_GROUPS, e.g. "main,+consult,-upstream": a leading profile name replaces the
 * settings file entirely; "+group" / "-group" entries apply in order on top of whatever came before.
 */
export function resolveToolSelection({ env = process.env, settings }: { env?: NodeJS.ProcessEnv, settings?: SettingsTools } = {}): ToolSelection {
  const sources: string[] = []
  let profile: ToolProfile = DEFAULT_PROFILE
  let enabled = new Set<ToolGroup>(PROFILES[DEFAULT_PROFILE])
  const fromEnv = env[TOOL_GROUPS_ENV]?.trim()
  const tokens = fromEnv ? fromEnv.split(',').map(token => token.trim()).filter(Boolean) : []
  const envSource = `${TOOL_GROUPS_ENV}="${fromEnv ?? ''}"`
  const envHasProfile = tokens.length > 0 && !/^[+-]/.test(tokens[0]!)

  if (settings && !envHasProfile) {
    const source = 'settings.yaml tools'
    if (settings.profile !== undefined) {
      profile = checkProfile(settings.profile, `${source}.profile`)
      enabled = new Set(PROFILES[profile])
    }
    for (const group of settings.enable ?? []) enabled.add(checkGroup(group, `${source}.enable`))
    for (const group of settings.disable ?? []) enabled.delete(checkGroup(group, `${source}.disable`))
    sources.push(source)
  }

  if (tokens.length) {
    tokens.forEach((token, index) => {
      if (index === 0 && envHasProfile) {
        profile = checkProfile(token, envSource)
        enabled = new Set(PROFILES[profile])
        return
      }
      const sign = token[0]
      if (sign !== '+' && sign !== '-') {
        throw new Error(`Invalid entry "${token}" in ${envSource}: only the first entry may be a profile; use +group or -group after it.`)
      }
      const group = checkGroup(token.slice(1), envSource)
      if (sign === '+') enabled.add(group)
      else enabled.delete(group)
    })
    sources.push(envSource)
  }

  if (!sources.length) sources.push('default')
  return { profile, enabled, sources }
}

/** Startup path: environment plus the settings file under the data root. */
export function loadToolSelection({ env = process.env, root }: { env?: NodeJS.ProcessEnv, root?: string } = {}): ToolSelection {
  const file = settingsPath(root)
  let settings: SettingsTools | undefined
  try { settings = readSettingsTools(file) }
  catch (error) { throw new Error(`Cannot read tool settings from ${file}: ${(error as Error).message}`) }
  return resolveToolSelection({ env, settings })
}

export function selectionFor(profile: ToolProfile, changes: { enable?: ToolGroup[], disable?: ToolGroup[] } = {}): ToolSelection {
  const enabled = new Set<ToolGroup>(PROFILES[profile])
  for (const group of changes.enable ?? []) enabled.add(group)
  for (const group of changes.disable ?? []) enabled.delete(group)
  return { profile, enabled, sources: ['explicit'] }
}

export function describeSelection(selection: ToolSelection): string {
  const on = GROUP_NAMES.filter(group => selection.enabled.has(group))
  const off = GROUP_NAMES.filter(group => !selection.enabled.has(group))
  const count = on.reduce((total, group) => total + TOOL_GROUPS[group].length, 0) + 1
  const row = (group: ToolGroup, state: string) => `| \`${group}\` | ${state} | ${TOOL_GROUPS[group].length} | ${TOOL_GROUPS[group].join(', ')} |`
  return [
    `## contribbot tools`,
    '',
    `Profile: \`${selection.profile}\` · Source: ${selection.sources.join(' then ')} · Tools registered: ${count} (including ${SELF_CHECK_TOOL})`,
    '',
    '| Group | State | Tools | Remark (tool names) |',
    '| --- | --- | --- | --- |',
    ...on.map(group => row(group, 'on')),
    ...off.map(group => row(group, 'off')),
    '',
    '### How to change',
    '',
    `- Settings file \`${settingsPath()}\`:`,
    '',
    '  ```yaml',
    '  tools:',
    `    profile: main        # ${Object.keys(PROFILES).join(' | ')}`,
    '    enable: [github]     # groups to add',
    '    disable: []          # groups to remove',
    '  ```',
    '',
    `- Or the environment variable \`${TOOL_GROUPS_ENV}\`, e.g. \`main,+github,-upstream\`. A leading profile replaces the settings file; +/- entries apply on top.`,
    '- The selection is read once at startup: restart the host or reconnect the MCP server after changing it.',
    '- With the `github` group off, use the host\'s own GitHub capability (for example `gh`) for issue/PR lists, details, CI and review comments.',
  ].join('\n')
}
