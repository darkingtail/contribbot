import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RepoConfig } from '../../storage/repo-config.js'
import { validatePathSegment } from '../../utils/config.js'
import { resolveRepo } from '../../utils/resolve-repo.js'
import { assertNoSymlinks } from 'contribbot-core/storage/paths'
import { projectDirectory, repositoryDisplay, type RepositoryInput, type RepositoryRef } from 'contribbot-core/repository/ref'
import { knowledgeDirectory, knowledgeEntryPath, listKnowledgeEntries } from 'contribbot-core/knowledge/entries'

export function getKnowledgeDir(repository: RepositoryRef): string {
  return knowledgeDirectory(projectDirectory(repository))
}

export function getKnowledgePath(repository: RepositoryRef, knowledgeName: string): string {
  return knowledgeEntryPath(projectDirectory(repository), knowledgeName)
}

export function knowledgeExists(repository: RepositoryRef, knowledgeName: string): boolean {
  const path = getKnowledgePath(repository, knowledgeName)
  assertNoSymlinks(path)
  return existsSync(path)
}

export function assertKnowledgeProject(repository: RepositoryRef): void {
  if (!new RepoConfig(projectDirectory(repository)).load()) {
    throw new Error(`Knowledge project ${repositoryDisplay(repository)} is not initialized.`)
  }
}

export function listProjectKnowledge(repository: RepositoryRef): Array<{ name: string, description: string }> {
  const dir = getKnowledgeDir(repository)
  assertNoSymlinks(dir)
  if (!existsSync(dir)) return []
  assertKnowledgeProject(repository)
  return listKnowledgeEntries(projectDirectory(repository))
}

export async function knowledgeList(repo?: RepositoryInput): Promise<string> {
  const { repository } = await resolveRepo(repo)
  assertKnowledgeProject(repository)
  const dir = getKnowledgeDir(repository)
  const label = repositoryDisplay(repository)

  assertNoSymlinks(dir)
  if (!existsSync(dir)) {
    return `## Knowledge — ${label}\n\n_No knowledge yet. Use \`knowledge_write\` to create one._`
  }

  const entries = listProjectKnowledge(repository)

  if (entries.length === 0) {
    return `## Knowledge — ${label}\n\n_No knowledge found._`
  }

  const lines = [
    `## Knowledge — ${label} (${entries.length})`,
    '',
    '| Name | Description |',
    '| --- | --- |',
    ...entries.map(e => `| \`${e.name}\` | ${e.description || '—'} |`),
  ]

  return lines.join('\n')
}

export async function knowledgeRead(knowledgeName: string, repo?: RepositoryInput): Promise<string> {
  const { repository } = await resolveRepo(repo)
  assertKnowledgeProject(repository)
  const path = getKnowledgePath(repository, knowledgeName)
  assertNoSymlinks(path)

  if (!existsSync(path)) {
    return `Error: Knowledge "${knowledgeName}" not found. Use \`knowledge_list\` to see available entries.`
  }

  return readFileSync(path, 'utf-8')
}

export async function knowledgeWrite(knowledgeName: string, content: string, repo?: RepositoryInput): Promise<string> {
  const { repository } = await resolveRepo(repo)
  assertKnowledgeProject(repository)
  const path = getKnowledgePath(repository, knowledgeName)
  const dir = join(getKnowledgeDir(repository), validatePathSegment(knowledgeName))

  assertNoSymlinks(path)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  assertNoSymlinks(path)
  writeFileSync(path, content, 'utf-8')
  return `Knowledge "${knowledgeName}" written to ${path}`
}
