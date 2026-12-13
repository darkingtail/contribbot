import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  parseRepositoryInput,
  projectDataRoot,
  projectDirectory,
  type RepositoryInput,
  type RepositoryRef,
} from 'contribbot-core/repository/ref'

export function getGitHubToken(): string | undefined {
  return process.env.GITHUB_TOKEN
}

export function getProjectRoot(override?: string): string {
  if (override) {
    return resolve(override)
  }

  // Walk up from cwd to find monorepo root (has pnpm-workspace.yaml)
  let dir = process.cwd()
  while (dir !== dirname(dir)) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) {
      return dir
    }
    dir = dirname(dir)
  }

  return process.cwd()
}

export { validatePathSegment } from 'contribbot-core/storage/paths'

export function getProjectDir(repository: RepositoryInput, dataRoot?: string): string {
  return projectDirectory(parseRepositoryInput(repository), dataRoot)
}

export function getProjectRootDir(dataRoot?: string): string {
  return projectDataRoot(dataRoot)
}

export function getRepositoryProjectDir(repository: RepositoryRef, dataRoot?: string): string {
  return projectDirectory(repository, dataRoot)
}
