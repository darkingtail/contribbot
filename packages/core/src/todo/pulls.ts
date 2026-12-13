import { z } from 'zod'
import { repositoryDisplay, repositoryIdentityKey, repositoryRefSchema, repositoryWebUrl, sameRepository, type RepositoryRef } from '../repository/ref.js'

export const todoPullSchema = z.object({
  repo: repositoryRefSchema,
  number: z.number().int().positive().safe(),
}).strict()

export type TodoPull = z.infer<typeof todoPullSchema>

export function pullIdentity(pull: TodoPull): string {
  return JSON.stringify([repositoryIdentityKey(pull.repo), pull.number])
}

export function normalizeTodoPulls(value: unknown): TodoPull[] {
  const unique = new Map<string, TodoPull>()
  for (const pull of z.array(todoPullSchema).parse(value)) {
    unique.set(pullIdentity(pull), pull)
  }
  return [...unique.values()]
}

// Pull links of one Todo (local app API and MCP); moved from mcp in package boundary K3.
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
