import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from './server.js'
import { buildGuide, buildInstructions, guideTopics, mentionedTools } from './instructions.js'
import {
  ALL_TOOL_NAMES, GROUP_NAMES, loadToolSelection, MERGED_TOOLS, PROFILES, readSettingsTools, resolveToolSelection,
  SELF_CHECK_TOOL, selectionFor, TOOL_GROUPS, type ToolGroup, type ToolSelection,
} from './tool-groups.js'

// Tool layering T1 and T3 (docs/plans/2026-12-05-tool-layering-design.md §5, §9–10).
const PROMPTS = ['daily-sync', 'start-task', 'pre-submit', 'weekly-review'] as const
const PROMPT_ARGS: Record<string, Record<string, string>> = { 'start-task': { item: '1' }, 'pre-submit': { pr: '7' } }

let open: Array<{ client: Client, server: ReturnType<typeof createServer> }> = []
afterEach(async () => {
  for (const { client, server } of open) {
    await client.close()
    await server.close()
  }
  open = []
})

async function connect(tools: ToolSelection) {
  const server = createServer({ tools })
  const client = new Client({ name: 'contribbot-test', version: '0.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  open.push({ client, server })
  return client
}

const expectedTools = (enabled: Iterable<ToolGroup>): string[] => [...enabled].flatMap((group): string[] => [...TOOL_GROUPS[group]]).concat(SELF_CHECK_TOOL).sort()
const disabledTools = (enabled: ReadonlySet<ToolGroup>): string[] => GROUP_NAMES.filter(group => !enabled.has(group)).flatMap((group): string[] => [...TOOL_GROUPS[group]])

const mergedAway = (text: string) => Object.keys(MERGED_TOOLS).filter(name => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text))

const SELECTIONS: Array<[string, ToolSelection]> = [
  ['main', selectionFor('main')],
  ['full', selectionFor('full')],
  ['patrol', selectionFor('patrol')],
  ...GROUP_NAMES.map(group => [`full -${group}`, selectionFor('full', { disable: [group] })] as [string, ToolSelection]),
  ...GROUP_NAMES.filter(group => !(PROFILES.main as readonly string[]).includes(group))
    .map(group => [`main +${group}`, selectionFor('main', { enable: [group] })] as [string, ToolSelection]),
]

describe('tool group table', () => {
  it('covers every registered tool exactly once', async () => {
    const client = await connect(selectionFor('full'))
    const { tools } = await client.listTools()
    const names = tools.map(tool => tool.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names.filter(name => name !== SELF_CHECK_TOOL).sort()).toEqual([...ALL_TOOL_NAMES].sort())
    expect(ALL_TOOL_NAMES).toHaveLength(71)
    expect(new Set(ALL_TOOL_NAMES).size).toBe(71)
  })

  it('registers the design counts after the merge: main 34, full 72, patrol 49', async () => {
    for (const [profile, count] of [['main', 34], ['full', 72], ['patrol', 49]] as const) {
      const client = await connect(selectionFor(profile))
      expect((await client.listTools()).tools, profile).toHaveLength(count)
    }
  })
})

describe.each(SELECTIONS)('selection %s', (_label, selection) => {
  it('lists exactly the tools of the enabled groups plus the self-check tool', async () => {
    const client = await connect(selection)
    const names = (await client.listTools()).tools.map(tool => tool.name).sort()
    expect(names).toEqual(expectedTools(selection.enabled))
  })

  it('never names a disabled or merged-away tool in the instructions or prompts', async () => {
    const client = await connect(selection)
    const disabled = new Set<string>(disabledTools(selection.enabled))
    const instructions = client.getInstructions() ?? ''
    expect(mergedAway(instructions)).toEqual([])
    expect(mentionedTools(instructions).filter(tool => disabled.has(tool))).toEqual([])
    for (const topic of guideTopics(selection.enabled)) {
      const guide = buildGuide(topic, selection.enabled)
      expect(mergedAway(guide), topic).toEqual([])
      expect(mentionedTools(guide).filter(tool => disabled.has(tool)), topic).toEqual([])
    }
    const { prompts } = await client.listPrompts()
    for (const { name } of prompts) {
      const prompt = await client.getPrompt({ name, arguments: PROMPT_ARGS[name] ?? {} })
      const text = prompt.messages.map(message => (message.content as { text: string }).text).join('\n')
      expect(mentionedTools(text).filter(tool => disabled.has(tool)), name).toEqual([])
      expect(mergedAway(text), name).toEqual([])
    }
  })
})

describe('instructions and prompts', () => {
  it('keeps the main-chain rules and points at the host for GitHub in the default profile', () => {
    const text = buildInstructions(selectionFor('main').enabled)
    expect(text).toContain('缺少完成决定时')
    expect(text).toContain('须带完整 completion')
    expect(text).toContain('使用宿主自己的 GitHub 能力')
    expect(text).toContain('contribbot_tools')
    expect(text).not.toContain('consult')
    const closing = buildGuide('closing', selectionFor('main').enabled)
    expect(closing).toContain('todo_done(item=稳定ID, completion)')
    expect(closing).toContain('issue_close(todo_item=稳定ID, completion)')
    expect(buildGuide('workflows', selectionFor('main').enabled)).toContain('knowledge://project/')
  })

  // Codex repeats the instructions in every tool description, so their size is paid once per tool.
  it.each(SELECTIONS)('keeps the always-sent instructions short for %s', (_label, selection) => {
    expect(buildInstructions(selection.enabled).length).toBeLessThanOrEqual(1500)
  })

  it('indexes every available guide topic, and only those', () => {
    for (const [label, { enabled }] of SELECTIONS) {
      const indexed = [...buildInstructions(enabled).matchAll(/^- ([a-z]+)：/gm)].map(match => match[1])
      expect(indexed, label).toEqual(guideTopics(enabled))
    }
    expect(guideTopics(selectionFor('main').enabled)).not.toContain('consult')
  })

  it('drops the host GitHub hint when the github group is on', () => {
    const text = buildInstructions(selectionFor('full').enabled)
    expect(text).not.toContain('使用宿主自己的 GitHub 能力')
    expect(buildGuide('delivery', selectionFor('full').enabled)).toContain('pr_review_comments')
  })

  it('registers all four prompts in main and full, and only those whose groups are on otherwise', async () => {
    for (const profile of ['main', 'full'] as const) {
      const names = (await (await connect(selectionFor(profile))).listPrompts()).prompts.map(prompt => prompt.name).sort()
      expect(names, profile).toEqual([...PROMPTS].sort())
    }
    const patrol = (await (await connect(selectionFor('patrol'))).listPrompts()).prompts.map(prompt => prompt.name)
    expect(patrol).toEqual(['weekly-review'])
  })

  it('routes start-task to a confirmed managed plan, and names the gap instead of falling back when execution is off', async () => {
    const promptText = async (selection: ToolSelection) => {
      const prompt = await (await connect(selection)).getPrompt({ name: 'start-task', arguments: { item: '1' } })
      return (prompt.messages[0]!.content as { text: string }).text
    }
    const managed = await promptText(selectionFor('main'))
    expect(managed).toContain('todo_plan')
    expect(managed).toContain('next_suggestion')
    expect(managed).not.toContain('todo_progress')
    expect(managed).toMatch(/Do not silently fall back/)
    const off = await promptText(selectionFor('main', { disable: ['execution'] }))
    expect(off).toContain(SELF_CHECK_TOOL)
    expect(off).toMatch(/only keep an unmanaged record if the user chooses that/)
    expect(buildInstructions(selectionFor('main').enabled)).toMatch(/实施前默认先用 todo_plan/)
  })

  it('uses the host GitHub capability in prompts when the github group is off', async () => {
    const client = await connect(selectionFor('main'))
    const prompt = await client.getPrompt({ name: 'pre-submit', arguments: { pr: '7' } })
    const text = (prompt.messages[0]!.content as { text: string }).text
    expect(text).toContain('`gh`')
    expect(text).toContain('pr_create')
  })
})

describe('contribbot_tools', () => {
  it('reports the profile, every group state and how to enable one', async () => {
    const client = await connect(selectionFor('main', { enable: ['knowledge'] }))
    const result = await client.callTool({ name: SELF_CHECK_TOOL, arguments: {} })
    const text = (result.content as Array<{ text: string }>)[0]!.text
    expect(text).toContain('Profile: `main`')
    expect(text).toContain('Tools registered: 40')
    expect(text).toMatch(/\| `knowledge` \| on \|/)
    expect(text).toMatch(/\| `github` \| off \|/)
    expect(text).toContain('CONTRIBBOT_TOOL_GROUPS')
    expect(text).toContain('settings.yaml')
  })

  it('returns the detailed rules of a topic and refuses one whose group is off', async () => {
    const client = await connect(selectionFor('main'))
    const read = await client.callTool({ name: SELF_CHECK_TOOL, arguments: { topic: 'closing' } })
    expect((read.content as Array<{ text: string }>)[0]!.text).toBe(buildGuide('closing', selectionFor('main').enabled))
    expect((await client.callTool({ name: SELF_CHECK_TOOL, arguments: { topic: 'consult' } })).isError).toBe(true)
  })
})

describe('selection sources', () => {
  const groups = (selection: ToolSelection) => [...selection.enabled].sort()

  it('defaults to main', () => {
    const selection = resolveToolSelection({ env: {} })
    expect(selection.profile).toBe('main')
    expect(groups(selection)).toEqual([...PROFILES.main].sort())
    expect(selection.sources).toEqual(['default'])
  })

  it('applies the environment profile and +/- entries in order', () => {
    const selection = resolveToolSelection({ env: { CONTRIBBOT_TOOL_GROUPS: ' main, +consult ,-upstream,+github,-github ' } })
    expect(groups(selection)).toEqual(['consult', 'delivery', 'execution', 'project', 'todo'])
  })

  it('applies settings, then environment modifiers on top; an environment profile replaces settings', () => {
    const settings = { profile: 'patrol', enable: ['bounty'], disable: ['github'] }
    expect(groups(resolveToolSelection({ env: {}, settings }))).toEqual(['bounty', 'knowledge', 'patrol', 'project', 'todo', 'upstream'])
    expect(groups(resolveToolSelection({ env: { CONTRIBBOT_TOOL_GROUPS: '-bounty' }, settings }))).toEqual(['knowledge', 'patrol', 'project', 'todo', 'upstream'])
    const replaced = resolveToolSelection({ env: { CONTRIBBOT_TOOL_GROUPS: 'main' }, settings })
    expect(groups(replaced)).toEqual([...PROFILES.main].sort())
    expect(replaced.sources).toEqual(['CONTRIBBOT_TOOL_GROUPS="main"'])
  })

  it('refuses unknown names and names them in the error', () => {
    expect(() => resolveToolSelection({ env: { CONTRIBBOT_TOOL_GROUPS: 'main,+gitlab' } })).toThrow(/Unknown tool group "gitlab"/)
    expect(() => resolveToolSelection({ env: { CONTRIBBOT_TOOL_GROUPS: 'everything' } })).toThrow(/Unknown tool profile "everything"/)
    expect(() => resolveToolSelection({ env: { CONTRIBBOT_TOOL_GROUPS: 'main,github' } })).toThrow(/only the first entry may be a profile/)
    expect(() => resolveToolSelection({ env: {}, settings: { disable: ['upstreams'] } })).toThrow(/Unknown tool group "upstreams" in settings.yaml tools.disable/)
  })

  it('reads settings.yaml under the data root and rejects malformed tool settings', () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'contribbot-tools-'))
    try {
      expect(loadToolSelection({ env: {}, root }).sources).toEqual(['default'])
      const file = join(root, 'settings.yaml')
      fs.writeFileSync(file, 'other: 1\ntools:\n  enable: [github]\n')
      expect(loadToolSelection({ env: {}, root }).enabled.has('github')).toBe(true)
      fs.writeFileSync(file, 'tools:\n  enable: github\n')
      expect(() => loadToolSelection({ env: {}, root })).toThrow(/tools.enable" must be a list/)
      fs.writeFileSync(file, 'tools:\n  groups: [github]\n')
      expect(() => readSettingsTools(file)).toThrow(/unknown key\(s\) under "tools": groups/)
      fs.writeFileSync(file, 'tools:\n  profile: nope\n')
      expect(() => loadToolSelection({ env: {}, root })).toThrow(/Unknown tool profile "nope"/)
    }
    finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
})

describe('merged tools (T3)', () => {
  const repo = { platform: 'github', instance: 'https://github.com', path: 'fixture/merged' }
  const call = async (name: string, args: Record<string, unknown>) => {
    const client = await connect(selectionFor('full'))
    const result = await client.callTool({ name, arguments: { repo, ...args } })
    return { isError: result.isError === true, text: (result.content as Array<{ text: string }>)[0]?.text ?? '' }
  }

  it('no longer registers the merged-away names', async () => {
    const names = (await (await connect(selectionFor('full'))).listTools()).tools.map(tool => tool.name)
    expect(names.filter(name => name in MERGED_TOOLS)).toEqual([])
    for (const name of ['project_lifecycle', 'todo_maintain', 'todo_context', 'upstream_list', 'upstream_sync_check']) expect(names).toContain(name)
  })

  it('todo_maintain checks parameters per action before touching data', async () => {
    expect(await call('todo_maintain', { action: 'compact', item: '1' })).toMatchObject({ isError: true, text: expect.stringMatching(/action=compact does not take: item/) })
    expect(await call('todo_maintain', { action: 'restore' })).toMatchObject({ isError: true, text: expect.stringMatching(/action=restore requires item/) })
    expect(await call('todo_maintain', { action: 'reopen', item: 'x', keep: 3, force: true })).toMatchObject({ isError: true, text: expect.stringMatching(/does not take: keep, force/) })
    expect(await call('todo_maintain', { action: 'delete', item: 'x', before: '2025-01-01' })).toMatchObject({ isError: true, text: expect.stringMatching(/does not take: before/) })
    expect(await call('todo_maintain', { action: 'purge', item: 'x' })).toMatchObject({ isError: true })
  })

  it('upstream_list needs upstream_repo with version; upstream_sync_check history takes nothing else', async () => {
    expect(await call('upstream_list', { version: '1.0.0' })).toMatchObject({ isError: true, text: expect.stringMatching(/requires upstream_repo/) })
    expect(await call('upstream_sync_check', {})).toMatchObject({ isError: true, text: expect.stringMatching(/requires upstream_repo unless history=true/) })
    expect(await call('upstream_sync_check', { history: true, version: '1.0.0' })).toMatchObject({ isError: true, text: expect.stringMatching(/history=true does not take: version/) })
  })

  it('project_lifecycle requires an action', async () => {
    expect(await call('project_lifecycle', {})).toMatchObject({ isError: true })
  })
})
