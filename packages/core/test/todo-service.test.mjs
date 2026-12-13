import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  addLocalTodo, addTodoNote, archiveSelected, cancelTodo, completeLocalTodo, deleteLocalTodo, planTodoAdd, previewArchive,
  restoreTodo, setTodoStatus,
  TodoConflictError, TodoNotFoundError,
} from '../dist/todo/service.js'
import { TodoStore } from '../dist/todo/store.js'

// Todo application service (local app API §4.3 B1, package boundary K3): the local writes the MCP
// tools and the app API share. Network-free; stale views raise TodoConflictError.

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'core-todo-service-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('planTodoAdd separates issue refs (GitHub, MCP only) from slugs and explicit refs', () => {
  assert.deepEqual(planTodoAdd('#12 fix the crash'), { title: 'fix the crash', ref: '#12', issue_number: 12, slug: null })
  assert.deepEqual(planTodoAdd('Fix it', '12'), { title: 'Fix it', ref: '#12', issue_number: 12, slug: null })
  assert.deepEqual(planTodoAdd('Play', 'playground'), { title: 'Play', ref: 'playground', issue_number: null, slug: null })
  assert.equal(planTodoAdd('Update the docs for the API').slug, 'update-docs-api')
  assert.match(planTodoAdd('整理文档').slug, /^idea-/)
})

test('addLocalTodo creates once per request id, de-duplicates slugs and refuses issue refs', (t) => {
  const dir = directory(t)
  const first = addLocalTodo(dir, { text: 'Tidy docs', request_id: 'r1' })
  assert.equal(first.outcome, 'created')
  assert.equal(first.todo.ref, 'tidy-docs')
  assert.ok(existsSync(join(dir, 'todos', 'tidy-docs.md')))
  assert.equal(addLocalTodo(dir, { text: 'Tidy docs', request_id: 'r1' }).outcome, 'already_added')
  assert.equal(addLocalTodo(dir, { text: 'Tidy docs' }).todo.ref, 'tidy-docs-2')
  assert.equal(addLocalTodo(dir, { text: 'Again', ref: 'tidy-docs' }).outcome, 'exists')
  assert.throws(() => addLocalTodo(dir, { text: '#3 crash' }), /through the agent/)
  assert.throws(() => addLocalTodo(dir, { text: 'x', unknown: true }), { name: 'ZodError' })
  assert.equal(new TodoStore(dir).list().length, 2)
})

test('status and notes check the view the caller saw; archive checks the previewed snapshot', (t) => {
  const dir = directory(t)
  const { todo } = addLocalTodo(dir, { text: 'Write tests' })
  const id = todo.id
  assert.throws(() => setTodoStatus(dir, id, { status: 'active', expected_status: 'backlog', expected_lifecycle_revision: 0 }), TodoConflictError)
  assert.throws(() => setTodoStatus(dir, id, { status: 'active', expected_status: 'idea', expected_lifecycle_revision: 1 }), TodoConflictError)
  assert.equal(setTodoStatus(dir, id, { status: 'active', expected_status: 'idea', expected_lifecycle_revision: 0 }).changed, true)
  assert.throws(() => setTodoStatus(dir, 't-missing', { status: 'idea', expected_status: 'idea', expected_lifecycle_revision: 0 }), TodoNotFoundError)

  assert.equal(addTodoNote(dir, id, { note: 'Once.', expected_lifecycle_revision: 0 }).result, 'appended')
  assert.equal(addTodoNote(dir, id, { note: 'Once.', expected_lifecycle_revision: 0 }).result, 'already_recorded')
  assert.equal(readFileSync(join(dir, 'todos', 'write-tests.md'), 'utf8').split('Once.').length, 2)

  assert.equal(cancelTodo(dir, id, { decision: 'Dropped.', expected_lifecycle_revision: 0 }).status, 'cancelled')
  assert.throws(() => cancelTodo(dir, id, { decision: 'Other.', expected_lifecycle_revision: 0 }), TodoConflictError)

  const { eligible } = previewArchive(dir)
  assert.deepEqual(eligible.map(item => item.todo_id), [id])
  const [refused] = archiveSelected(dir, [{ todo_id: id, snapshot: '0'.repeat(64) }])
  assert.deepEqual([refused.result, refused.conflict], ['failed', true])
  assert.equal(archiveSelected(dir, eligible)[0].result, 'success')
  assert.equal(new TodoStore(dir).listArchived()[0].id, id)
  assert.throws(() => addTodoNote(dir, id, { note: 'Late.', expected_lifecycle_revision: 0 }), TodoConflictError)
})

test('delete removes the Todo and its record; complete and restore keep the archive two-step', (t) => {
  const dir = directory(t)
  addLocalTodo(dir, { text: 'Drop me' })
  const kept = addLocalTodo(dir, { text: 'Finish me' }).todo
  assert.equal(deleteLocalTodo(dir, 'drop-me').title, 'Drop me')
  assert.equal(existsSync(join(dir, 'todos', 'drop-me.md')), false)
  assert.throws(() => deleteLocalTodo(dir, 'drop-me'), TodoNotFoundError)

  const done = completeLocalTodo(dir, kept.id)
  assert.equal(done.status, 'done')
  assert.equal(new TodoStore(dir).listArchived().length, 0)
  archiveSelected(dir, previewArchive(dir).eligible)
  assert.equal(new TodoStore(dir).list().length, 0)
  assert.throws(() => restoreTodo(dir, 'finish-me'), /Exact stable Todo id/)
  assert.equal(restoreTodo(dir, kept.id).status, 'done')
  assert.equal(new TodoStore(dir).list()[0].id, kept.id)
})
