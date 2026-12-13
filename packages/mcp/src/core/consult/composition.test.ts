import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import * as todos from '../storage/todo-store.js'
import * as coreRecords from 'contribbot-core/todo/records'
import * as enums from '../enums.js'
import * as coreEnums from 'contribbot-core/todo/enums'

it('keeps Todo storage and locking behind the shared Core composition adapter', () => {
  const compositionSource = readFileSync(fileURLToPath(new URL('./composition.ts', import.meta.url)), 'utf8')

  expect(compositionSource).not.toMatch(/storage\/todo-store|storage\/todo-lock|execution\/workflow/)
  expect(compositionSource).toMatch(/createFileTodoReadPort/)
  expect(compositionSource).toMatch(/withTodoLock/)
})

it('keeps one implementation for the Todo read and enums', () => {
  expect(todos.currentTodoExecution).toBe(coreRecords.currentTodoExecution)
  expect(enums.TODO_STATUSES).toBe(coreEnums.TODO_STATUSES)
})

// Package boundary K3: MCP imports core directly. A module that only forwards core exports is a
// second path to the same code, and test spies on it miss callers that use the other path.
it('has no module that only forwards contribbot-core', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const forwarding: string[] = []
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
        const code = readFileSync(path, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').trim()
        const statements = code.split(/\n(?=export|import)/).map(part => part.trim()).filter(Boolean)
        if (statements.length > 0 && statements.every(part => /^export\s[\s\S]*from\s+'contribbot-core[^']*'$/.test(part))) {
          forwarding.push(path.slice(root.length))
        }
      }
    }
  }
  walk(root)
  expect(forwarding).toEqual([])
})
