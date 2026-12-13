import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listKnowledgeEntries, readKnowledgeEntry } from '../dist/knowledge/entries.js'
import { readTodoRecord, todoRecordPath } from '../dist/todo/refs.js'

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'core-record-read-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('Todo records are found by ref with the rule MCP writes them by', t => {
  const root = directory(t)
  assert.equal(todoRecordPath(root, '#281'), join(root, 'todos', '281.md'))
  assert.equal(todoRecordPath(root, 'idea-1'), join(root, 'todos', 'idea-1.md'))
  for (const ref of ['281', '#x', '../escape', 'a/b', 'con', 'trailing.']) assert.throws(() => todoRecordPath(root, ref), /Invalid/)
  assert.equal(readTodoRecord(root, '#281'), null)
  mkdirSync(join(root, 'todos'))
  writeFileSync(join(root, 'todos', '281.md'), '# Record\n')
  assert.equal(readTodoRecord(root, '#281'), '# Record\n')
  symlinkSync(join(root, 'todos', '281.md'), join(root, 'todos', 'linked.md'))
  assert.throws(() => readTodoRecord(root, 'linked'), /symbolic|symlink/i)
})

test('knowledge entries list README documents and read them without writing', t => {
  const root = directory(t)
  assert.deepEqual(listKnowledgeEntries(root), [])
  mkdirSync(join(root, 'knowledge', 'testing'), { recursive: true })
  mkdirSync(join(root, 'knowledge', 'empty'))
  writeFileSync(join(root, 'knowledge', 'testing', 'README.md'), '---\nname: Testing\ndescription: How we test\n---\n# Testing\n')
  assert.deepEqual(listKnowledgeEntries(root), [{ name: 'testing', description: 'How we test' }])
  assert.match(readKnowledgeEntry(root, 'testing'), /# Testing/)
  assert.equal(readKnowledgeEntry(root, 'missing'), null)
  assert.throws(() => readKnowledgeEntry(root, '../x'), /Invalid path segment/)
})
