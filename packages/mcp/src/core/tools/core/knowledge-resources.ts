import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { RepoConfig } from '../../storage/repo-config.js'
import { assertNoSymlinks } from 'contribbot-core/storage/paths'
import { validatePathSegment } from '../../utils/config.js'
import { projectDataRoot, repositoryDisplay } from 'contribbot-core/repository/ref'
import { listStoredProjects } from './project-list.js'
import { listProjectKnowledge } from './knowledge.js'
import { readKnowledgeEntry } from 'contribbot-core/knowledge/entries'

interface KnowledgeEntry {
  digest: string
  repo: string
  name: string
  description: string
}

const digestPattern = /^[a-f0-9]{64}$/

export function listAllKnowledge(): KnowledgeEntry[] {
  return (listStoredProjects() ?? []).flatMap(({ directory, config }) =>
    listProjectKnowledge(config.repository).map(entry => ({
      digest: basename(directory),
      repo: repositoryDisplay(config.repository),
      name: entry.name,
      description: entry.description,
    })),
  )
}

export function readKnowledge(digest: string, knowledgeName: string): string | null {
  if (!digestPattern.test(digest)) throw new Error('Invalid project digest in knowledge URI.')
  validatePathSegment(knowledgeName)
  const directory = join(projectDataRoot(), 'projects', 'v1', digest)
  assertNoSymlinks(directory)
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isDirectory()) throw new Error(`Invalid knowledge project directory: ${directory}`)
  if (!new RepoConfig(directory).load()) {
    throw new Error(`Missing schema v3 repository config: ${directory}`)
  }
  return readKnowledgeEntry(directory, knowledgeName)
}
