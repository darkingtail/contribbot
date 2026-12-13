import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TodoRequestStore, todoAddFingerprint } from 'contribbot-core/todo/requests'
import { RepoConfig } from '../../storage/repo-config.js'
import { TodoStore } from '../../storage/todo-store.js'
import { testProjectDirectory, testRepository } from '../../utils/test-repository.js'
import { todoAdd, todoArchive, todoDelete, todoDone } from './todos.js'
import { todoCompact } from './todo-compact.js'

// Batch 2 of docs/plans/2026-09-24-todo-workflow-next-steps.md §5: a creation request retried
// after a lost reply converges on one Todo.

const github = vi.hoisted(() => ({ getIssue: vi.fn() }))
vi.mock('../../clients/github.js', () => github)

let home: string
let directory: string
const repo = testRepository

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'todo-add-request-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  directory = testProjectDirectory()
  new RepoConfig(directory).save({
    schema_version: 3, repository: repo, lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const todoId = (text: string) => /Todo ID: `(t-[^`]+)`/.exec(text)?.[1]
const records = () => existsSync(join(directory, 'todos')) ? readdirSync(join(directory, 'todos')).sort() : []

it('returns the original Todo when the same request is retried', async () => {
  const first = await todoAdd('Parse config files', undefined, repo, 'req-1')
  const again = await todoAdd('Parse config files', undefined, repo, 'req-1')
  expect(todoId(again)).toBe(todoId(first))
  expect(again).toMatch(/Already added by request `req-1`.*Nothing new was created/)
  expect(new TodoStore(directory).list()).toHaveLength(1)
  expect(records()).toEqual(['parse-config-files.md'])
  expect(new TodoRequestStore(directory).get('req-1')).toMatchObject({ state: 'created', todo_id: todoId(first) })
})

it('rejects a reused request_id with different input and writes nothing', async () => {
  await todoAdd('Parse config files', undefined, repo, 'req-1')
  const before = new TodoStore(directory).list()
  await expect(todoAdd('Something else', undefined, repo, 'req-1')).rejects.toThrow(/already used for different Todo input.*Nothing was written/)
  await expect(todoAdd('Parse config files', 'custom-ref', repo, 'req-1')).rejects.toThrow(/different Todo input/)
  expect(new TodoStore(directory).list()).toEqual(before)
})

it('keeps the old behaviour without a request_id and never merges different keys by text', async () => {
  await todoAdd('Parse config files', undefined, repo)
  await todoAdd('Parse config files', undefined, repo)
  await todoAdd('Parse config files', undefined, repo, 'req-a')
  await todoAdd('Parse config files', undefined, repo, 'req-b')
  expect(new TodoStore(directory).list().map(todo => todo.ref)).toEqual([
    'parse-config-files', 'parse-config-files-2', 'parse-config-files-3', 'parse-config-files-4',
  ])
})

it('finishes a create interrupted after the request was reserved, with the reserved Todo ID', async () => {
  const id = 't-00000000-0000-4000-8000-000000000001'
  new TodoRequestStore(directory).reserve({
    request_id: 'req-1', fingerprint: todoAddFingerprint({ text: 'Parse config files', ref: null }),
    todo_id: id, ref: 'parse-config-files', title: 'Parse config files', type: 'chore',
  })
  const result = await todoAdd('Parse config files', undefined, repo, 'req-1')
  expect(todoId(result)).toBe(id)
  expect(result).toMatch(/completed the interrupted request/)
  expect(new TodoStore(directory).list().map(todo => todo.id)).toEqual([id])
  expect(records()).toEqual(['parse-config-files.md'])
  expect(new TodoRequestStore(directory).get('req-1')?.state).toBe('created')
})

it('finishes a create interrupted after the Todo was written but before its record', async () => {
  const id = 't-00000000-0000-4000-8000-000000000002'
  new TodoRequestStore(directory).reserve({
    request_id: 'req-1', fingerprint: todoAddFingerprint({ text: 'Parse config files', ref: null }),
    todo_id: id, ref: 'parse-config-files', title: 'Parse config files', type: 'chore',
  })
  new TodoStore(directory).add({ ref: 'parse-config-files', title: 'Parse config files', type: 'chore', id })
  expect(records()).toEqual([])
  const result = await todoAdd('Parse config files', undefined, repo, 'req-1')
  expect(todoId(result)).toBe(id)
  expect(new TodoStore(directory).list()).toHaveLength(1)
  expect(records()).toEqual(['parse-config-files.md'])
})

it('does not recreate a Todo deleted after its request', async () => {
  const id = todoId(await todoAdd('Parse config files', undefined, repo, 'req-1'))
  await todoDelete(id!, repo)
  const retry = await todoAdd('Parse config files', undefined, repo, 'req-1')
  expect(retry).toMatch(new RegExp(`already created Todo \`${id}\`, which has since been deleted. Nothing was created`))
  expect(new TodoStore(directory).list()).toEqual([])
  expect(new TodoRequestStore(directory).get('req-1')?.state).toBe('deleted')
})

it('answers from the archive, and does not recreate after the archive is compacted', async () => {
  const id = todoId(await todoAdd('Parse config files', undefined, repo, 'req-1'))!
  await todoDone(id, repo)
  const preview = await todoArchive(repo)
  const snapshot = /\| ([a-f0-9]{64}) \|/.exec(preview)?.[1]
  expect(snapshot, preview).toBeTruthy()
  await todoArchive(repo, [{ todo_id: id, snapshot: snapshot! }])
  expect(await todoAdd('Parse config files', undefined, repo, 'req-1')).toMatch(/Already added .* archived since/)
  await todoCompact(undefined, 0, repo)
  expect(await todoAdd('Parse config files', undefined, repo, 'req-1')).toMatch(/has since been deleted/)
  expect(new TodoStore(directory).list()).toEqual([])
})

it('creates one Todo when several processes send the same request at once', async () => {
  const worker = fileURLToPath(new URL('./__fixtures__/todo-add-request-worker.ts', import.meta.url))
  const run = () => new Promise<{ result?: string, error?: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker, JSON.stringify(repo), 'req-race', 'Parse config files'], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home }, windowsHide: true,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1)!)) : reject(new Error(err)))
  })
  const results = await Promise.all([run(), run(), run(), run()])
  expect(results.map(item => item.error)).toEqual([undefined, undefined, undefined, undefined])
  const ids = new Set(results.map(item => todoId(item.result!)))
  expect(ids.size).toBe(1)
  expect(new TodoStore(directory).list()).toHaveLength(1)
  expect(records()).toEqual(['parse-config-files.md'])
}, 30_000)

it('validates the request_id shape', async () => {
  await expect(todoAdd('Parse config files', undefined, repo, 'bad id')).rejects.toThrow(/request_id must be/)
  expect(existsSync(join(directory, 'todos.yaml'))).toBe(false)
})
