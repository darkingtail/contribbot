// A second writer process for the B1 concurrency test. It calls core's Todo service, the same
// functions the MCP tools call, so it stands in for MCP writing the same Todo as the API.
import { addTodoNote, setTodoStatus, TodoConflictError } from 'contribbot-core/todo/service'
import { TodoStore } from 'contribbot-core/todo/store'

const [directory, todoId, label, rounds] = process.argv.slice(2)
let changes = 0
let conflicts = 0
for (let index = 0; index < Number(rounds); index++) {
  const todo = new TodoStore(directory).list().find(item => item.id === todoId)
  const revision = todo.lifecycle_revision ?? 0
  addTodoNote(directory, todoId, { note: `${label} note ${index}`, expected_lifecycle_revision: revision })
  const next = todo.status === 'idea' ? 'backlog' : 'idea'
  try {
    if (setTodoStatus(directory, todoId, { status: next, expected_status: todo.status, expected_lifecycle_revision: revision }).changed) changes++
  }
  catch (error) {
    if (!(error instanceof TodoConflictError)) throw error
    conflicts++
  }
}
process.stdout.write(JSON.stringify({ changes, conflicts }))
