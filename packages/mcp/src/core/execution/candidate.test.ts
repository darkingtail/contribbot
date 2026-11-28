import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { captureCandidate, readCandidateFile, verifyCandidateManifest } from './candidate.js'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) }
})

const originalSpawn = vi.mocked(spawnSync).getMockImplementation()!

describe('candidate capture against real Git repositories', () => {
  let root: string
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'core.hooksPath=nonexistent-hooks',
    '-c', 'commit.gpgSign=false',
    ...args,
  ], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

  beforeEach(() => {
    vi.mocked(spawnSync).mockReset().mockImplementation(originalSpawn)
    root = mkdtempSync(join(tmpdir(), 'contribbot candidate-'))
    git('init', '--quiet', '--initial-branch=fixture')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('config', 'core.autocrlf', 'false')
    writeFileSync(join(root, '.gitignore'), 'ignored/\n')
    writeFileSync(join(root, 'source.txt'), 'original\n')
    git('add', '.')
    git('commit', '--quiet', '-m', 'fixture baseline')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('is stable and read-only on an unchanged checkout', () => {
    const before = git('status', '--porcelain=v1')
    const candidate = captureCandidate(root)
    expect(candidate.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(candidate.head).toBe(git('rev-parse', 'HEAD'))
    expect(captureCandidate(root)).toEqual(candidate)
    expect(git('status', '--porcelain=v1')).toBe(before)
    expect(candidate.files.find(file => file.path === 'source.txt')?.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(candidate)).not.toContain('original\n')
  })

  it('includes unstaged content, additions and deletion without changing HEAD', () => {
    const initial = captureCandidate(root)
    writeFileSync(join(root, 'source.txt'), 'changed\n')
    const modified = captureCandidate(root)
    expect(modified.head).toBe(initial.head)
    expect(modified.digest).not.toBe(initial.digest)
    writeFileSync(join(root, 'new file.txt'), 'new\n')
    const added = captureCandidate(root)
    expect(added.digest).not.toBe(modified.digest)
    expect(added.files.find(file => file.path === 'new file.txt')?.index_mode).toBeNull()
    rmSync(join(root, 'source.txt'))
    const deleted = captureCandidate(root)
    expect(deleted.digest).not.toBe(added.digest)
    expect(deleted.files.find(file => file.path === 'source.txt')?.digest).toBeNull()
  })

  it('includes staged content, index changes and executable mode', () => {
    const initial = captureCandidate(root)
    writeFileSync(join(root, 'source.txt'), 'staged\n')
    git('add', 'source.txt')
    writeFileSync(join(root, 'source.txt'), 'original\n')
    expect(captureCandidate(root).digest).not.toBe(initial.digest)
    const staged = captureCandidate(root)
    git('update-index', '--chmod=+x', 'source.txt')
    expect(captureCandidate(root).digest).not.toBe(staged.digest)
  })

  it('uses NUL-delimited paths, including non-ASCII names', () => {
    writeFileSync(join(root, '测试 文档.txt'), 'content')
    if (process.platform !== 'win32') writeFileSync(join(root, 'line\n"quote".txt'), 'content')
    const names = captureCandidate(root).files.map(file => file.path)
    expect(names).toContain('测试 文档.txt')
    if (process.platform !== 'win32') expect(names).toContain('line\n"quote".txt')
  })

  it('excludes ignored output but still includes ignored tracked files', () => {
    const initial = captureCandidate(root)
    mkdirSync(join(root, 'ignored'))
    writeFileSync(join(root, 'ignored', 'output'), 'untracked output')
    expect(captureCandidate(root).digest).toBe(initial.digest)
    git('add', '--force', 'ignored/output')
    const tracked = captureCandidate(root)
    writeFileSync(join(root, 'ignored', 'output'), 'changed tracked output')
    expect(captureCandidate(root).digest).not.toBe(tracked.digest)
  })

  it('rejects non-root paths, symlinked directories and nonrepositories', () => {
    mkdirSync(join(root, 'nested'))
    expect(() => captureCandidate(join(root, 'nested'))).toThrow(/root/i)
    const external = mkdtempSync(join(tmpdir(), 'contribbot outside-'))
    try {
      expect(() => captureCandidate(external)).toThrow()
      writeFileSync(join(external, 'secret'), 'outside')
      symlinkSync(external, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => captureCandidate(root)).toThrow(/symbolic|symlink|junction/i)
    }
    finally {
      rmSync(join(root, 'link'), { force: true, recursive: true })
      rmSync(external, { recursive: true, force: true })
    }
  })

  it('rejects gitlink entries even when the submodule is not checked out', () => {
    git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},submodule`)
    expect(() => captureCandidate(root)).toThrow(/submodule/i)
  })

  it('rejects unmerged index stages', () => {
    const oid = git('rev-parse', 'HEAD:source.txt')
    execFileSync('git', ['update-index', '--index-info'], {
      cwd: root,
      input: `0 ${'0'.repeat(40)}\tsource.txt\n100644 ${oid} 1\tsource.txt\n100644 ${oid} 2\tsource.txt\n`,
      windowsHide: true,
    })
    expect(() => captureCandidate(root)).toThrow(/unmerged/i)
  })

  it('bounds files and bytes instead of silently hashing partial content', () => {
    expect(() => captureCandidate(root, { maxFiles: 1 })).toThrow(/limit/i)
    expect(() => captureCandidate(root, { maxFileBytes: 1 })).toThrow(/limit/i)
    expect(() => captureCandidate(root, { maxTotalBytes: 1 })).toThrow(/limit/i)
  })

  it.skipIf(process.platform === 'win32')('captures unstaged executable bit changes', () => {
    const initial = captureCandidate(root)
    chmodSync(join(root, 'source.txt'), 0o755)
    expect(captureCandidate(root).digest).not.toBe(initial.digest)
  })

  it('does not include the contents of a deleted file in its manifest', () => {
    const original = readFileSync(join(root, 'source.txt'), 'utf8')
    rmSync(join(root, 'source.txt'))
    const candidate = captureCandidate(root)
    expect(JSON.stringify(candidate)).not.toContain(original)
    expect(candidate.files.find(file => file.path === 'source.txt')?.digest).toBeNull()
  })

  it('ignores ambient Git redirection and configuration injection', () => {
    const expected = captureCandidate(root)
    vi.stubEnv('GIT_DIR', join(root, 'not-the-git-directory'))
    vi.stubEnv('GIT_WORK_TREE', join(root, 'another-worktree'))
    vi.stubEnv('GIT_INDEX_FILE', join(root, 'another-index'))
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.bare')
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'true')
    expect(captureCandidate(root)).toEqual(expected)
  })

  const textLink = (path = 'locales', target: string | Buffer = 'src/locales') => {
    git('config', 'core.symlinks', 'false')
    writeFileSync(join(root, path), target)
    const oid = git('hash-object', '-w', '--no-filters', '--', path)
    git('update-index', '--add', '--cacheinfo', `120000,${oid},${path}`)
    return oid
  }

  it('captures a Windows text checkout of a tracked directory link without changing Git', () => {
    const oid = textLink()
    const status = git('status', '--porcelain=v1')
    const index = git('ls-files', '--stage')
    const candidate = captureCandidate(root)
    const link = candidate.files.find(file => file.path === 'locales')!
    expect(link).toMatchObject({ index_mode: '120000', index_oid: oid, executable: false, kind: 'symlink' })
    expect(Object.keys(link)).toEqual(['path', 'index_mode', 'index_oid', 'executable', 'digest', 'kind'])
    expect(link.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(readCandidateFile(candidate, link).toString()).toBe('src/locales')
    expect(captureCandidate(root)).toEqual(candidate)
    expect(git('status', '--porcelain=v1')).toBe(status)
    expect(git('ls-files', '--stage')).toBe(index)
  })

  it('binds link text and index independently, detects retargeting and records deletion', () => {
    textLink()
    const initial = captureCandidate(root)
    const link = initial.files.find(file => file.path === 'locales')!
    writeFileSync(join(root, 'locales'), 'another-target')
    const changed = captureCandidate(root)
    expect(changed.digest).not.toBe(initial.digest)
    expect(changed.files.find(file => file.path === 'locales')!.index_oid).toBe(link.index_oid)
    expect(() => readCandidateFile(initial, link)).toThrow(/changed/i)
    const oid = git('hash-object', '-w', '--no-filters', '--', 'locales')
    git('update-index', '--cacheinfo', `120000,${oid},locales`)
    expect(captureCandidate(root).digest).not.toBe(changed.digest)
    rmSync(join(root, 'locales'))
    expect(captureCandidate(root).files.find(file => file.path === 'locales')).toMatchObject({ digest: null, kind: 'symlink' })
  })

  it('keeps version-one ordinary manifests byte-compatible and verifies historical manifests', () => {
    const candidate = captureCandidate(root)
    const { digest, ...body } = candidate
    const legacy = { ...body, files: body.files.map(({ path, index_mode, index_oid, executable, digest }) =>
      ({ path, index_mode, index_oid, executable, digest })) }
    expect(JSON.stringify(body)).toBe(JSON.stringify(legacy))
    expect(createHash('sha256').update(JSON.stringify(legacy)).digest('hex')).toBe(digest)
    expect(() => verifyCandidateManifest(candidate, {
      digest, root: candidate.root, git_dir: candidate.git_dir, common_dir: candidate.common_dir,
    })).not.toThrow()
    expect(candidate.files.every(file => !Object.hasOwn(file, 'kind'))).toBe(true)
  })

  it('hashes and reads link text as raw bytes with independent link and total bounds', () => {
    const bytes = Buffer.from([0xff, 0xfe, 0, 13, 10, 0x61])
    textLink('alias', bytes)
    const candidate = captureCandidate(root, { maxLinkBytes: bytes.length })
    const link = candidate.files.find(file => file.path === 'alias')!
    expect(link.digest).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(readCandidateFile(candidate, link)).toEqual(bytes)
    expect(() => captureCandidate(root, { maxLinkBytes: bytes.length - 1 })).toThrow(/limit/i)
    const ordinaryBytes = readFileSync(join(root, '.gitignore')).length + readFileSync(join(root, 'source.txt')).length
    expect(() => captureCandidate(root, { maxTotalBytes: ordinaryBytes + bytes.length - 1 })).toThrow(/limit/i)
    writeFileSync(join(root, 'alias'), Buffer.alloc(8193))
    expect(() => captureCandidate(root)).toThrow(/limit/i)
  })

  it('uses typed effective core.symlinks and refuses plain-file type replacements', () => {
    textLink()
    git('config', '--unset', 'core.symlinks')
    const inherited = join(root, '.git/link-config')
    writeFileSync(inherited, '[core]\nsymlinks = off\n')
    git('config', 'include.path', inherited)
    const candidate = captureCandidate(root)
    const link = candidate.files.find(file => file.path === 'locales')!
    expect(readCandidateFile(candidate, link).toString()).toBe('src/locales')
    git('config', '--unset', 'include.path')
    git('config', 'core.symlinks', 'yes')
    expect(() => captureCandidate(root)).toThrow(/type.*core.symlinks/i)
    expect(() => readCandidateFile(candidate, link)).toThrow(/type.*core.symlinks/i)
    git('config', 'core.symlinks', 'not-a-bool')
    expect(() => captureCandidate(root)).toThrow(/Candidate Git/i)
    expect(() => readCandidateFile(candidate, link)).toThrow(/Git config/i)
    git('config', '--unset', 'core.symlinks')
    // Hide ambient global values so the unset/default-true case is deterministic.
    vi.mocked(spawnSync).mockImplementation(((command: string, args: string[], options: object) => {
      if (args.includes('core.symlinks')) return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
      return originalSpawn(command, args, options)
    }) as typeof spawnSync)
    expect(() => captureCandidate(root)).toThrow(/type.*core.symlinks/i)
    expect(vi.mocked(spawnSync).mock.calls.some(([, args]) => args?.includes('core.symlinks'))).toBe(true)
  })

  it.each([2, 3])('rejects config drift at config read %s, including between samples', read => {
    let calls = 0
    vi.mocked(spawnSync).mockImplementation(((command: string, args: string[], options: object) => {
      if (args.includes('core.symlinks')) {
        return { status: 0, stdout: Buffer.from(++calls >= read ? 'false\n' : 'true\n'), stderr: Buffer.alloc(0) }
      }
      return originalSpawn(command, args, options)
    }) as typeof spawnSync)
    expect(() => captureCandidate(root)).toThrow(/changed/i)
  })

  it('rejects inconsistent link kinds even when a manifest digest has been recomputed', () => {
    textLink()
    const candidate = captureCandidate(root)
    const link = candidate.files.find(file => file.path === 'locales')!
    delete link.kind
    const { digest: _digest, ...body } = candidate
    candidate.digest = createHash('sha256').update(JSON.stringify(body)).digest('hex')
    expect(() => verifyCandidateManifest(candidate, {
      digest: candidate.digest, root: candidate.root, git_dir: candidate.git_dir, common_dir: candidate.common_dir,
    })).toThrow(/kind/i)
    expect(() => readCandidateFile(candidate, link)).toThrow(/kind/i)
  })

  it('rejects linked ancestors in capture and in reads from an already captured manifest', () => {
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'nested/file.txt'), 'inside')
    git('add', 'nested/file.txt')
    const candidate = captureCandidate(root)
    const file = candidate.files.find(file => file.path === 'nested/file.txt')!
    renameSync(join(root, 'nested'), join(root, 'real-nested'))
    symlinkSync(join(root, 'real-nested'), join(root, 'nested'), process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(root, '.git/info/exclude'), 'nested\n')
    try {
      expect(() => captureCandidate(root)).toThrow(/ancestor/i)
      expect(() => readCandidateFile(candidate, file)).toThrow(/ancestor/i)
    }
    finally { unlinkSync(join(root, 'nested')) }
    expect(readFileSync(join(root, 'real-nested/file.txt'), 'utf8')).toBe('inside')
  })

  it.each(['untracked', 'regular-index', 'link-index'] as const)('rejects unsupported %s physical links without target disclosure', kind => {
    const path = kind === 'regular-index' ? 'source.txt' : 'alias'
    if (kind === 'link-index') textLink(path, 'private-target')
    rmSync(join(root, path), { force: true })
    const target = join(root, '.git/private-target')
    mkdirSync(target)
    writeFileSync(join(target, 'marker'), 'must survive')
    symlinkSync(target, join(root, path), process.platform === 'win32' ? 'junction' : 'dir')
    if (kind === 'link-index') git('config', 'core.symlinks', process.platform === 'win32' ? 'true' : 'false')
    try {
      const message = kind === 'untracked' ? /untracked.*link|link.*ancestor/i : kind === 'regular-index' ? /regular index/i
        : process.platform === 'win32' ? /Windows native.*link/i : /type.*core.symlinks/i
      expect(() => captureCandidate(root)).toThrow(message)
      try { captureCandidate(root) }
      catch (error) { expect(String(error)).not.toContain('private-target') }
    }
    finally { unlinkSync(join(root, path)) }
    expect(readFileSync(join(target, 'marker'), 'utf8')).toBe('must survive')
  })

  it.skipIf(process.platform === 'win32')('captures POSIX native link bytes for dangling, directory, external and cyclic targets', () => {
    git('config', 'core.symlinks', 'true')
    const targets = ['../outside', join(root, '.git'), 'missing', 'alias-3']
    for (const [index, target] of targets.entries()) {
      const path = `alias-${index}`
      const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: target, encoding: 'utf8' }).trim()
      git('update-index', '--add', '--cacheinfo', `120000,${oid},${path}`)
      symlinkSync(target, join(root, path))
    }
    const candidate = captureCandidate(root)
    for (const [index, target] of targets.entries()) {
      const file = candidate.files.find(file => file.path === `alias-${index}`)!
      expect(file).toMatchObject({ kind: 'symlink', executable: false })
      expect(readCandidateFile(candidate, file)).toEqual(Buffer.from(target))
    }
    expect(() => captureCandidate(root, { maxLinkBytes: 1 })).toThrow(/limit/i)
    const first = candidate.files.find(file => file.path === 'alias-0')!
    unlinkSync(join(root, first.path))
    writeFileSync(join(root, first.path), targets[0]!)
    expect(() => readCandidateFile(candidate, first)).toThrow(/type.*core.symlinks/i)
  })

  it('never reads an external referent when capturing opaque link text', () => {
    const external = mkdtempSync(join(tmpdir(), 'contribbot-link-target-'))
    try {
      const secret = join(external, 'private.txt')
      writeFileSync(secret, 'first external content')
      textLink('alias', secret)
      const initial = captureCandidate(root)
      writeFileSync(secret, 'changed external content')
      expect(captureCandidate(root)).toEqual(initial)
      const link = initial.files.find(file => file.path === 'alias')!
      expect(readCandidateFile(initial, link).toString()).toBe(secret)
      expect(() => readCandidateFile(initial, link, 1)).toThrow(/limit/i)
    }
    finally { rmSync(external, { recursive: true, force: true }) }
  })

  it('distinguishes linked worktree HEAD/index identity from the common directory', () => {
    const outside = mkdtempSync(join(tmpdir(), 'contribbot-worktree-'))
    try {
      git('worktree', 'add', '--detach', outside, 'HEAD')
      const primary = captureCandidate(root)
      const linked = captureCandidate(outside)
      expect(linked.common_dir).toBe(primary.common_dir)
      expect(linked.git_dir).not.toBe(primary.git_dir)
      expect(linked.head).toBe(primary.head)
      expect(linked.digest).not.toBe(primary.digest)
      writeFileSync(join(outside, 'source.txt'), 'linked worktree changes')
      expect(captureCandidate(root)).toEqual(primary)
      expect(captureCandidate(outside).digest).not.toBe(linked.digest)
    }
    finally { rmSync(outside, { recursive: true, force: true }) }
  }, 15_000)
})
