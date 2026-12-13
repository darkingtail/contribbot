import { TodoStore } from '../../storage/todo-store.js'
import { appendTodoNoteUnlocked } from 'contribbot-core/todo/service'
import { TODO_UPDATABLE_STATUSES, validateEnum } from '../../enums.js'
import { resolveRepo } from '../../utils/resolve-repo.js'
import type { RepositoryInput } from 'contribbot-core/repository/ref'
import { linkTodoPull } from 'contribbot-core/todo/pulls'

export async function todoUpdate(
  item: string,
  fields: { status?: string; pr?: number; branch?: string; note?: string },
  repo?: RepositoryInput,
): Promise<string> {
  if (fields.status === 'done') {
    throw new Error('Use todo_done to close the execution and complete the Todo without archiving.')
  }
  const status = fields.status === undefined ? undefined : validateEnum(TODO_UPDATABLE_STATUSES, fields.status, 'status')
  const { repository, directory: contribDir } = await resolveRepo(repo)
  if (fields.pr !== undefined && (repository.platform !== 'github' || repository.instance !== 'https://github.com')) {
    throw new Error('Implicit PR associations support GitHub.com repositories only; no Todo or remote data was changed.')
  }
  const store = new TodoStore(contribDir)

  return store.transaction(() => {
    let resolved = store.resolveItem(item)
    if (!resolved) {
      throw new Error(`Todo not found: "${item}". Use todo_list to see available items.`)
    }
    if (fields.note && !resolved.item.ref) {
      throw new Error(`Todo "${resolved.item.title}" has no ref-backed record. Use todo_progress evidence or assign a ref before adding a note.`)
    }

    const { storeIndex } = resolved
    if (!resolved.item.id && resolved.item.ref && store.hasArchivedRef(resolved.item.ref)) {
      const identified = store.ensureTodoId(storeIndex)
      if (!identified) throw new Error(`Failed to assign a stable id to todo "${item}" before update.`)
      resolved = { ...resolved, item: identified }
    }

    // Build update fields
    const updateFields: Parameters<TodoStore['update']>[1] = {}
    const changes: string[] = []

    // Association is metadata, not a lifecycle transition or acceptance result.
    if (fields.pr !== undefined) {
      Object.assign(updateFields, linkTodoPull(resolved.item, repository, fields.pr))
      changes.push(`PR → #${fields.pr}`)
    }

    if (fields.branch !== undefined) {
      updateFields.branch = fields.branch
      changes.push(`branch → ${fields.branch}`)
    }

    // Explicit lifecycle decisions still pass the existing storage gates.
    if (status !== undefined) {
      updateFields.status = status
      changes.push(`status → ${fields.status}`)
    }

    const updated = store.update(storeIndex, updateFields)
    if (!updated) {
      throw new Error(`Failed to update todo at index ${storeIndex}.`)
    }

    // Notes go to the record once, through the same core rule the local app API uses.
    if (fields.note && updated.ref) {
      const result = appendTodoNoteUnlocked(contribDir, store, updated, fields.note)
      changes.push(result === 'appended' ? 'note appended' : 'note already recorded')
    }

    if (changes.length === 0) {
      return `No changes specified for: **${updated.title}**`
    }

    return `Updated **${updated.title}**: ${changes.join(', ')}`
  })
}
