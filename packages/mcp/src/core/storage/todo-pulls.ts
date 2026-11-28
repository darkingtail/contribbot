import { normalizeTodoPulls, pullIdentity, todoPullSchema } from 'contribbot-core/todo/pulls'
import type { TodoPull } from 'contribbot-core/todo/pulls'
import { repositoryDisplay, repositoryWebUrl, sameRepository, type RepositoryRef } from '../utils/repository-ref.js'
export { normalizeTodoPulls, pullIdentity, todoPullSchema } from 'contribbot-core/todo/pulls'
export type { TodoPull } from 'contribbot-core/todo/pulls'
type PullCarrier = { pr: number | null; pull_requests?: TodoPull[] }

// Legacy scalar PRs belong to the managed project, never a foreign PR target.
export function todoPulls(todo: PullCarrier, repo: RepositoryRef): TodoPull[] {
  const pulls = normalizeTodoPulls(todo.pull_requests ?? [])
  if (Number.isSafeInteger(todo.pr) && todo.pr! > 0) {
    const legacy = todoPullSchema.parse({ repo, number: todo.pr })
    if (!pulls.some(pull => pullIdentity(pull) === pullIdentity(legacy))) {
      pulls.push(legacy)
    }
  }
  return pulls
}

export function linkTodoPull(
  todo: PullCarrier,
  repo: RepositoryRef,
  number: number,
  relationRepo: RepositoryRef = repo,
): { pr: number | null; pull_requests: TodoPull[] } {
  const pull = todoPullSchema.parse({ repo: relationRepo, number })
  if (!sameRepository(repo, pull.repo)
    && repo.platform === 'github' && pull.repo.platform === 'github'
    && repo.instance === 'https://github.com' && pull.repo.instance === repo.instance
    && repo.path.toLowerCase() === pull.repo.path.toLowerCase()) {
    throw new Error('PR repository differs from the managed repository only by letter case; use the exact managed repository identity.')
  }
  return {
    pr: sameRepository(repo, pull.repo) ? number : todo.pr,
    pull_requests: normalizeTodoPulls([...todoPulls(todo, repo), pull]),
  }
}

export function formatTodoPullLinks(todo: PullCarrier, repo: RepositoryRef): string {
  return todoPulls(todo, repo).map(pull =>
    pull.repo.platform === 'github' && pull.repo.instance === 'https://github.com'
      ? `[${sameRepository(pull.repo, repo) ? '' : repositoryDisplay(pull.repo)}#${pull.number}](${repositoryWebUrl(pull.repo)}/pull/${pull.number})`
      : `${repositoryDisplay(pull.repo)}#${pull.number}`,
  ).join(', ') || '—'
}
