import { TodoStore } from '../../storage/todo-store.js'
import { resolveRepo } from '../../utils/resolve-repo.js'
import type { RepositoryInput } from 'contribbot-core/repository/ref'

export async function todoCompact(
  before?: string,
  keep?: number,
  repo?: RepositoryInput,
  force = false,
): Promise<string> {
  const { owner, name, directory: contribDir } = await resolveRepo(repo)
  const store = new TodoStore(contribDir)

  if (before && keep !== undefined) {
    throw new Error('Cannot use both "before" and "keep" — they are mutually exclusive.')
  }

  // No params — show archive stats
  if (!before && keep === undefined) {
    const archived = store.listArchived()
    if (archived.length === 0) {
      return `Archive is empty for ${owner}/${name}. Nothing to compact.`
    }
    const oldest = archived[0]?.archived ?? '—'
    const newest = archived[archived.length - 1]?.archived ?? '—'
    const withExecutions = archived.filter(item => item.executions.length > 0).length
    return [
      `## Archive — ${owner}/${name}`,
      '',
      `> ${archived.length} items · ${withExecutions} with execution history · oldest: ${oldest} · newest: ${newest}`,
      '',
      'Use `before` (date) or `keep` (count) to compact:',
      '- `todo_maintain(action="compact", before="2025-01-01")` — remove entries before this date',
      '- `todo_maintain(action="compact", keep=50)` — keep only the latest 50 entries',
      '',
      'Removing entries with execution history requires explicit `force=true`.',
    ].join('\n')
  }

  const result = store.compact({ before, keep, force })
  return `Compacted archive for ${owner}/${name}: removed ${result.removed}, remaining ${result.remaining}.`
}
