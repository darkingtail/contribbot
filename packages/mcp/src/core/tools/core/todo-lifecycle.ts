import { archiveSelected, previewArchive, restoreTodo, type ArchiveSelection } from 'contribbot-core/todo/service'
import { TodoStore } from '../../storage/todo-store.js'

import { resolveRepo } from '../../utils/resolve-repo.js'
import type { RepositoryInput } from 'contribbot-core/repository/ref'

export { archiveSelectionSchema, todoArchiveSnapshot, type ArchiveSelection } from 'contribbot-core/todo/service'

const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')

/** Preview and confirmation rules live in contribbot-core; this tool formats them as tables. */
export async function archiveTodos(repo?: RepositoryInput, selections?: ArchiveSelection[], prepare = false): Promise<string> {
  const { directory } = await resolveRepo(repo)
  if (prepare && selections !== undefined) throw new Error('Prepare identities and confirm archival in separate calls.')
  if (selections === undefined) {
    const { rows, eligible } = previewArchive(directory, { prepare })
    const lines = ['## Archive Preview', '', '| Todo ID | Title | Status | Snapshot | Note |', '| --- | --- | --- | --- | --- |']
    for (const row of rows) {
      lines.push(`| ${row.todo_id ?? 'unassigned'} | ${cell(row.title)} | ${row.status} | ${row.snapshot ?? '-'} | ${row.note} |`)
    }
    lines.push('', 'Pass only the entries explicitly selected by the user as selections. No archival was performed.',
      '```json', JSON.stringify(eligible, null, 2), '```')
    return lines.join('\n')
  }
  const results = archiveSelected(directory, selections)
  const lines = ['## Archive Results', '', '| Todo ID | Result | Note |', '| --- | --- | --- |']
  for (const row of results) {
    lines.push(row.result === 'success' ? `| ${row.todo_id} | success | ${row.note} |` : `| ${cell(row.todo_id)} | failed | ${cell(row.note)} |`)
  }
  if (!results.length) lines.push('', 'Empty selection; no changes.')
  return lines.join('\n')
}

export async function todoRestore(item: string, repo?: RepositoryInput): Promise<string> {
  const { directory } = await resolveRepo(repo)
  const current = restoreTodo(directory, item)
  return `Visible: ${current.title} · status: ${current.status} · Todo ID: \`${item}\`. No execution started.`
}

export async function todoReopen(item: string, repo?: RepositoryInput): Promise<string> {
  const { directory } = await resolveRepo(repo)
  const result = new TodoStore(directory).reopen(item)
  return `Reopened: ${result.item.title} · backlog · Todo ID: \`${item}\`. No execution started; use todo_activate when work begins.`
}

export async function todoCancel(repo: RepositoryInput, todoId: string, expectedLifecycleRevision: number, decision: string) {
  const { repository, directory } = await resolveRepo(repo)
  const todo = new TodoStore(directory).cancelTodo(todoId, expectedLifecycleRevision, decision)
  return { schema_version: 1 as const, repo: repository, todo_id: todoId, todo, archived: false }
}
