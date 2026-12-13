import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertNoSymlinks, validatePathSegment } from '../storage/paths.js'

export interface FrontmatterMeta {
  name: string
  description: string
}

export interface KnowledgeEntry {
  name: string
  description: string
}

export function parseFrontmatter(content: string): FrontmatterMeta {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return { name: '', description: '' }
  const fm = match[1] ?? ''
  const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? ''
  const description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? ''
  return { name, description }
}

export function knowledgeDirectory(projectDirectory: string): string {
  return join(projectDirectory, 'knowledge')
}

export function knowledgeEntryPath(projectDirectory: string, name: string): string {
  return join(knowledgeDirectory(projectDirectory), validatePathSegment(name), 'README.md')
}

/**
 * Knowledge entries of one project directory: `knowledge/<name>/README.md`. Read-only; an
 * absent directory is an empty list, and symbolic links or non-file documents are errors.
 */
export function listKnowledgeEntries(projectDirectory: string): KnowledgeEntry[] {
  const dir = knowledgeDirectory(projectDirectory)
  assertNoSymlinks(dir)
  if (!existsSync(dir)) return []
  if (!lstatSync(dir).isDirectory()) throw new Error(`Invalid project knowledge directory: ${dir}`)

  const entries = readdirSync(dir, { withFileTypes: true })
  if (entries.some(e => e.isSymbolicLink())) throw new Error(`Knowledge directory contains a symbolic link: ${dir}`)
  return entries
    .filter(e => e.isDirectory())
    .map((e) => {
      const docPath = knowledgeEntryPath(projectDirectory, e.name)
      assertNoSymlinks(docPath)
      if (!existsSync(docPath)) return null
      if (!lstatSync(docPath).isFile()) throw new Error(`Invalid project knowledge document: ${docPath}`)
      const meta = parseFrontmatter(readFileSync(docPath, 'utf-8'))
      return { name: e.name, description: meta.description || meta.name || e.name }
    })
    .filter((e): e is KnowledgeEntry => e !== null)
}

/** The entry's document, or null when it does not exist. */
export function readKnowledgeEntry(projectDirectory: string, name: string): string | null {
  const docPath = knowledgeEntryPath(projectDirectory, name)
  assertNoSymlinks(docPath)
  const docStat = lstatSync(docPath, { throwIfNoEntry: false })
  if (!docStat) return null
  if (!docStat.isFile()) throw new Error(`Invalid project knowledge document: ${docPath}`)
  return readFileSync(docPath, 'utf8')
}
