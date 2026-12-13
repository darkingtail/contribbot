import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { mentionedTools } from './instructions.js'
import { GROUP_NAMES, groupOfTool, MERGED_TOOLS, PROFILES, type ToolGroup } from './tool-groups.js'

// Tool layering T2 (docs/plans/2026-12-05-tool-layering-design.md §7): every skill declares the
// groups it needs; tools of default-off groups are optional and have a stated fallback.
const skillsRoot = fileURLToPath(new URL('../../../../skills', import.meta.url))
const skills = readdirSync(skillsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
const DEFAULT_ON = new Set<string>(PROFILES.main)

function load(skill: string) {
  const text = readFileSync(join(skillsRoot, skill, 'SKILL.md'), 'utf8')
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match) throw new Error(`${skill}: no frontmatter`)
  const metadata = (parse(match[1]!) as { metadata?: Record<string, unknown> }).metadata ?? {}
  const list = (key: string) => {
    const value = metadata[key]
    if (value === undefined) return []
    expect(typeof value, `${skill} ${key}`).toBe('string')
    return (value as string).split(/\s+/).filter(Boolean)
  }
  return { text, body: text.slice(match[0].length), required: list('tool-groups'), optional: list('optional-tool-groups') }
}

describe.each(skills)('skill %s', (skill) => {
  const { body, required, optional } = load(skill)
  const used = new Set(mentionedTools(body).map(tool => groupOfTool(tool)!))

  it('declares known groups, and exactly the groups its tools belong to', () => {
    for (const group of [...required, ...optional]) expect(GROUP_NAMES, `${skill}: ${group}`).toContain(group)
    expect(new Set([...required, ...optional]), skill).toEqual(used)
    expect(required.filter(group => optional.includes(group)), skill).toEqual([])
  })

  it('needs only default groups, unless the skill exists for a default-off group', () => {
    const offRequired = required.filter(group => !DEFAULT_ON.has(group))
    expect(offRequired, skill).toEqual(skill === 'consult' ? ['consult'] : [])
    if (offRequired.length) expect(body, skill).toContain('contribbot_tools')
  })

  it('names no tool that the T3 merge removed', () => {
    const files = [body, ...readdirSync(join(skillsRoot, skill), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'SKILL.md')
      .map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))]
    const stale = Object.keys(MERGED_TOOLS).filter(name => files.some(text => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text)))
    expect(stale, skill).toEqual([])
  })

  it('gives a fallback for every optional group', () => {
    for (const group of optional as ToolGroup[]) {
      if (group === 'github') expect(body, skill).toMatch(/`gh /)
      expect(body, `${skill}: ${group}`).toMatch(new RegExp(`可选 \`${group}\`（默认关闭）`))
    }
  })
})

it('covers all twelve skills', () => {
  expect(skills).toHaveLength(12)
})
