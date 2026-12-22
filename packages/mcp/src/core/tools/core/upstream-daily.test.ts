import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectDirectory, type RepositoryRef } from 'contribbot-core/repository/ref'
import { RepoConfig } from '../../storage/repo-config.js'
import { UpstreamStore } from 'contribbot-core/upstream/store'
import { suggestAction, upstreamDaily, upstreamDailyAct, upstreamDailySkipNoise } from './upstream-daily.js'

const github = vi.hoisted(() => ({ listReleases: vi.fn(), listTags: vi.fn(), getCompareCommits: vi.fn(), searchIssues: vi.fn() }))
vi.mock('../../clients/github.js', async (original) => ({
  ...await original<typeof import('../../clients/github.js')>(),
  ...github,
}))

let home: string
const source: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'source/ui' }
const unsupportedSources: RepositoryRef[] = [
  { platform: 'gitlab', instance: 'https://code.example.com/gitlab', path: 'source/ui' },
  { platform: 'github', instance: 'https://github.example.com', path: 'source/ui' },
]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'contribbot-daily-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

it.each(unsupportedSources)('rejects unsupported source $platform at $instance before GitHub requests or local writes', async (unsupportedSource) => {
  const repository: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'owner/repo' }
  const directory = projectDirectory(repository)
  new RepoConfig(directory).save({
    schema_version: 3, repository,
    lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
  })

  await expect(upstreamDaily(unsupportedSource, repository, 'v1')).rejects.toThrow(/GitHub operation does not support/)
  expect(github.listReleases).not.toHaveBeenCalled()
  expect(github.listTags).not.toHaveBeenCalled()
  expect(github.getCompareCommits).not.toHaveBeenCalled()
  expect(github.searchIssues).not.toHaveBeenCalled()
  expect(existsSync(join(directory, 'upstream.yaml'))).toBe(false)
})

it.each([
  { platform: 'gitlab', instance: 'https://code.example.com/gitlab', path: 'group/subgroup/ui' },
  { platform: 'github', instance: 'https://github.example.com', path: 'team/ui' },
] satisfies RepositoryRef[])('rejects unsupported target $platform at $instance before GitHub requests or local writes', async (repository) => {
  await expect(upstreamDaily(source, repository, 'v1')).rejects.toThrow(/only repositories on GitHub\.com/)
  expect(github.listReleases).not.toHaveBeenCalled()
  expect(github.listTags).not.toHaveBeenCalled()
  expect(github.getCompareCommits).not.toHaveBeenCalled()
  expect(github.searchIssues).not.toHaveBeenCalled()
  expect(existsSync(projectDirectory(repository))).toBe(false)
})

it('requires an initialized GitHub.com project before querying releases or writing an anchor', async () => {
  const repository: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'owner/repo' }
  await expect(upstreamDaily(source, repository, 'v1')).rejects.toThrow(/not initialized.*project_init/i)
  expect(github.listReleases).not.toHaveBeenCalled()
  expect(github.listTags).not.toHaveBeenCalled()
  expect(github.getCompareCommits).not.toHaveBeenCalled()
  expect(github.searchIssues).not.toHaveBeenCalled()
  expect(existsSync(projectDirectory(repository))).toBe(false)
})

const unsupportedTargets = [
  { platform: 'gitlab', instance: 'https://code.example.com/gitlab', path: 'group/subgroup/ui' },
  { platform: 'github', instance: 'https://github.example.com', path: 'team/ui' },
] satisfies RepositoryRef[]

it.each(unsupportedTargets.flatMap(repository => ['act', 'skip-noise'].map(action => ({ repository, action }))))(
  'rejects $action for unsupported target $repository.platform at $repository.instance without changing stored commits',
  async ({ repository, action }) => {
    const directory = projectDirectory(repository)
    new RepoConfig(directory).save({
      schema_version: 3, repository,
      lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
    })
    const store = new UpstreamStore(directory)
    store.addDailyCommits(source, [{ sha: 'abcdef0123456789', message: 'ci: update workflow', type: 'ci', date: '2026-10-01' }])
    const file = join(directory, 'upstream.yaml')
    const before = readFileSync(file, 'utf8')

    const operation = action === 'act'
      ? upstreamDailyAct(source, 'abcdef0', 'todo', undefined, repository)
      : upstreamDailySkipNoise(source, repository)
    await expect(operation).rejects.toThrow(/only repositories on GitHub\.com/)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(github.listReleases).not.toHaveBeenCalled()
    expect(github.listTags).not.toHaveBeenCalled()
    expect(github.getCompareCommits).not.toHaveBeenCalled()
    expect(github.searchIssues).not.toHaveBeenCalled()
  },
)

it('continues to update daily commits for an initialized GitHub.com project', async () => {
  const repository: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'owner/repo' }
  const directory = projectDirectory(repository)
  new RepoConfig(directory).save({
    schema_version: 3, repository,
    lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
  })
  const store = new UpstreamStore(directory)
  store.addDailyCommits(source, [
    { sha: 'abcdef0123456789', message: 'feat: button', type: 'feat', date: '2026-10-01' },
    { sha: '123456789abcdef0', message: 'ci: update workflow', type: 'ci', date: '2026-10-01' },
  ])

  await expect(upstreamDailyAct(source, 'abcdef0', 'todo', undefined, repository)).resolves.toContain('action')
  await expect(upstreamDailySkipNoise(source, repository)).resolves.toContain('Skipped **1**')
  expect(store.getDaily(source).commits.map(commit => commit.action)).toEqual(['todo', 'skip'])
})

it('fetches GitHub commits into the exact source identity without touching a same-path source', async () => {
  const repository: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'owner/repo' }
  const directory = projectDirectory(repository)
  new RepoConfig(directory).save({
    schema_version: 3, repository,
    lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
  })
  const other: RepositoryRef = { ...source, instance: 'https://github.example.com' }
  const store = new UpstreamStore(directory)
  store.addVersion(other, 'other-anchor', [])
  store.addDailyCommits(other, [
    { sha: 'abcdef0123456789', message: 'other instance', type: 'feat', date: '2026-10-01' },
  ])
  github.listReleases.mockResolvedValue([])
  github.getCompareCommits.mockResolvedValue({
    commits: [{
      sha: 'abcdef0123456789',
      commit: { message: 'feat: new | widget', author: { date: '2026-10-02T00:00:00Z' } },
    }],
  })
  github.searchIssues.mockResolvedValue([])

  const output = await upstreamDaily(source, repository, 'v1')
  expect(output).toContain('1 new')
  expect(output).toContain('feat: new \\| widget')
  expect(github.getCompareCommits).toHaveBeenCalledWith('source', 'ui', 'v1', 'HEAD')
  expect(store.getLatestVersionTag(source)).toBe('v1')
  expect(store.getDaily(source).commits[0]).toMatchObject({ message: 'feat: new | widget', action: null })
  expect(store.getLatestVersionTag(other)).toBe('other-anchor')
  expect(store.getDaily(other).commits[0]).toMatchObject({ message: 'other instance', action: null })
})

const target: RepositoryRef = { platform: 'github', instance: 'https://github.com', path: 'owner/repo' }

function initTarget() {
  const directory = projectDirectory(target)
  new RepoConfig(directory).save({
    schema_version: 3, repository: target,
    lifecycle: { status: 'active' }, parent: { status: 'unknown' }, tracking: { status: 'pending' },
  })
  return directory
}

async function fetchTitles(titles: string[], directory = initTarget()) {
  github.listReleases.mockResolvedValue([])
  github.searchIssues.mockResolvedValue([])
  github.getCompareCommits.mockResolvedValue({
    commits: titles.map((message, i) => ({
      sha: String(i).padStart(16, '0'), commit: { message, author: { date: '2026-10-02T00:00:00Z' } },
    })),
  })
  await upstreamDaily(source, target, 'v1')
  return new UpstreamStore(directory).getDaily(source).commits
}

it.each([
  ['[SECU-748] fix: escape html', 'fix'],
  ['[INFRA-1240] fix(security): pin image', 'fix'],
  ['[WEB-1][MOBILE-22] feat: shared editor', 'feat'],
  ['[WEB-1] [#42] refactor: split store', 'refactor'],
  ['[WEB-1]perf: cache list', 'perf'],
  ['[WEB-1] feat!: drop old API', 'feat'],
  ['[WEB-1] ci: cache pnpm', 'ci'],
  ['[WEB-1] build(docker): slim image', 'build'],
  ['fix: no ticket', 'fix'],
  ['[WEB-1] improve the editor', 'chore'],
  ['[WEB-1]', 'chore'],
])('stores the conventional type of %j as %s', async (title, type) => {
  expect((await fetchTitles([title]))[0]).toMatchObject({ message: title, type })
})

it.each([
  ['chore', '[INFRA-9] chore(deps): refresh lockfile'],
  ['fix', '[SECU-1] [WEB-2] fix(deps): refresh lockfile'],
  ['chore', 'chore(deps): refresh lockfile'],
])('suggests skipping %s commits scoped to dependencies: %s', (type, title) => {
  expect(suggestAction(type, title)).toBe('skip')
})

it('skips ticket-prefixed ci, build and deps commits as noise and keeps fixes pending', async () => {
  await fetchTitles([
    '[WEB-1] ci: cache pnpm', '[WEB-2] build: slim image', '[WEB-3] chore(deps): refresh lockfile', '[WEB-4] fix: login loop',
  ])
  await expect(upstreamDailySkipNoise(source, target)).resolves.toContain('Skipped **3**')
  expect(new UpstreamStore(projectDirectory(target)).getDaily(source).commits.map(c => c.action))
    .toEqual(['skip', 'skip', 'skip', null])
})

it.each([
  ['[SECU-748] fix: escape html output', 'escape html output'],
  ['[INFRA-1240] fix(security): pin image digest', 'security pin image digest'],
  ['fix(security): pin image digest', 'security pin image digest'],
  ['[WEB-1] feat(web,admin)!: shared editor toolbar', 'web admin shared editor toolbar'],
  ['fix(ui): editor toolbar', 'ui editor toolbar'],
  ['fix(editor): editor toolbar overflow', 'editor toolbar overflow'],
  ['[WEB-1][MOBILE-22] feat!: shared editor toolbar', 'shared editor toolbar'],
  ['[WEB-1] fix login redirect loop', 'login redirect loop'],
  ['fix: login redirect loop', 'login redirect loop'],
  ['[Button] crash on click', '[Button] crash click'],
])('searches %j without ticket numbers or the type word', async (title, keywords) => {
  await fetchTitles([title])
  expect(github.searchIssues).toHaveBeenCalledWith(`${keywords} repo:owner/repo`, 3)
})

it.each(['[WEB-1]', '[WEB-1] fix(security):', 'fix(security): x'])('does not search %j, which has no subject words', async (title) => {
  await fetchTitles([title])
  expect(github.searchIssues).not.toHaveBeenCalled()
})

it('leaves the stored type of an already recorded commit unchanged on refetch', async () => {
  const directory = initTarget()
  const store = new UpstreamStore(directory)
  store.addDailyCommits(source, [
    { sha: '0'.repeat(16), message: '[SECU-748] fix: escape html', type: 'chore', date: '2026-10-01' },
  ])
  expect(await fetchTitles(['[SECU-748] fix: escape html'], directory)).toMatchObject([{ type: 'chore' }])
})
