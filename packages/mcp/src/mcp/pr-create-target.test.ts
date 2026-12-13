import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from './server.js'
import { selectionFor } from './tool-groups.js'
import { RepoConfig } from '../core/storage/repo-config.js'
import { TodoStore } from '../core/storage/todo-store.js'
import { RemoteEffects } from 'contribbot-core/todo/remote-effects'
import { projectDirectory, type RepositoryRef } from 'contribbot-core/repository/ref'
import { createPull } from '../core/clients/github.js'

vi.mock('../core/clients/github.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../core/clients/github.js')>(),
  createPull: vi.fn(),
}))

describe('pr_create MCP destination', () => {
  const repo: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'owner/repo' }
  const target: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'upstream/repo' }
  let home: string
  let client: Client
  let server: ReturnType<typeof createServer>
  let store: TodoStore

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'pr-target-mcp-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    new RepoConfig(projectDirectory(repo)).save({
      schema_version: 3, repository: repo, lifecycle: { status: 'active' },
      parent: { status: 'unknown' }, tracking: { status: 'pending' },
    })
    store = new TodoStore(projectDirectory(repo))
    vi.mocked(createPull).mockReset()
    server = createServer({ tools: selectionFor('full') })
    client = new Client({ name: 'pr-target-test', version: '0.0.0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([client.connect(a), server.connect(b)])
  })

  afterEach(async () => {
    await client.close()
    await server.close()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  it('forwards a complete uninitialized target and stores its relation in the managed project', async () => {
    const todo = store.add({ ref: 'upstream-bug', title: 'Bug', type: 'bug' })
    store.update(0, { pr: 12 })
    vi.mocked(createPull).mockResolvedValue({ number: 77 } as Awaited<ReturnType<typeof createPull>>)
    const tools = await client.listTools()
    const tool = tools.tools.find(entry => entry.name === 'pr_create')!
    expect(tool.inputSchema.required).toContain('repo')
    expect(tool.inputSchema.required ?? []).not.toContain('target_repo')
    expect(tool.inputSchema.properties).toHaveProperty('target_repo')

    const result = await client.callTool({ name: 'pr_create', arguments: {
      repo, target_repo: target, title: 'Fix bug', head: 'owner:fix/bug', base: 'preview', todo_item: todo.id,
    } })
    expect(result.isError, JSON.stringify(result)).not.toBe(true)
    expect(JSON.stringify(result.content)).toContain('https://github.com/upstream/repo/pull/77')
    expect(createPull).toHaveBeenCalledWith('upstream', 'repo', 'Fix bug', 'owner:fix/bug', 'preview', expect.any(String), undefined)
    expect(store.get(0)).toMatchObject({ pr: 12, pull_requests: [
      { repo, number: 12 }, { repo: target, number: 77 },
    ] })
    expect(new RemoteEffects(projectDirectory(repo), todo.id!).list()[0]?.request.repo).toEqual(target)
    expect(existsSync(projectDirectory(target))).toBe(false)
  })

  it('rejects malformed targets at the MCP boundary without touching the Todo', async () => {
    const todo = store.add({ ref: 'invalid-target', title: 'Bug', type: 'bug' })
    const before = readFileSync(join(projectDirectory(repo), 'todos.yaml'))
    for (const target_repo of [
      'upstream/repo',
      { platform: 'github', path: 'upstream/repo' },
      { ...target, path: 'upstream/../repo' },
      { ...target, instance: 'https://github.com?token=secret' },
    ]) {
      const result = await client.callTool({ name: 'pr_create', arguments: {
        repo, target_repo, title: 'Fix', head: 'owner:fix', base: 'preview', todo_item: todo.id,
      } })
      expect(result.isError).toBe(true)
    }
    expect(readFileSync(join(projectDirectory(repo), 'todos.yaml'))).toEqual(before)
    expect(new RemoteEffects(projectDirectory(repo), todo.id!).list()).toEqual([])
    expect(createPull).not.toHaveBeenCalled()
    expect(existsSync(projectDirectory(target))).toBe(false)
  })
})
