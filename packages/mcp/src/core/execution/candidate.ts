import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { CandidateReference } from 'contribbot-core/execution/contracts'

export interface CandidateFile {
  path: string
  index_mode: string | null
  index_oid: string | null
  executable: boolean
  digest: string | null
  kind?: 'symlink'
}

export interface Candidate {
  version: 1
  root: string
  git_dir: string
  common_dir: string
  head: string
  digest: string
  files: CandidateFile[]
}

export interface CandidateLimits {
  maxFiles?: number
  maxFileBytes?: number
  maxTotalBytes?: number
  maxLinkBytes?: number
}

const maxLinkBytes = 8192

function validateKind(file: CandidateFile): void {
  if ((file.kind !== undefined && file.kind !== 'symlink')
    || (file.kind === 'symlink') !== (file.index_mode === '120000')
    || (file.kind === 'symlink' && file.executable)) {
    throw new Error('Candidate file kind does not match its index mode.')
  }
}

export function verifyCandidateManifest(value: unknown, expected: CandidateReference): void {
  if (!value || typeof value !== 'object') throw new Error('Candidate manifest must be an object.')
  const manifest = value as Candidate
  const { digest, ...body } = manifest
  const reference = { digest, root: manifest.root, git_dir: manifest.git_dir, common_dir: manifest.common_dir }
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || !isDeepStrictEqual(reference, expected)
    || createHash('sha256').update(JSON.stringify(body)).digest('hex') !== digest) {
    throw new Error('Candidate manifest does not support the recorded observation.')
  }
  manifest.files.forEach(validateKind)
}

function git(root: string, args: string[], absentConfig = false): string {
  // A caller's GIT_INDEX_FILE/GIT_DIR must not redirect inspection to another checkout.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  }
  const result = spawnSync(process.platform === 'win32' ? 'git.exe' : 'git', [
    '--no-optional-locks', '--no-lazy-fetch', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args,
  ], { cwd: root, env, windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  if (absentConfig && result.status === 1 && !result.error && !result.signal && !result.stderr?.length) return ''
  // ls-files may emit incomplete sparse-index output and errors with status zero.
  if (result.error || result.status !== 0 || result.signal || result.stderr?.length || !result.stdout) {
    throw new Error(`Candidate Git ${args[0]} could not read complete local metadata without side effects.`)
  }
  const bytes = result.stdout
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Unsupported non-UTF-8 Git output.')
  return text
}

function symlinkConfig(root: string): boolean {
  const value = git(root, ['config', '--type=bool', '--get', 'core.symlinks'], true).replace(/\r?\n$/, '')
  if (!['', 'true', 'false'].includes(value)) throw new Error('Unsupported core.symlinks configuration.')
  return value !== 'false'
}

function line(root: string, args: string[]): string {
  return git(root, args).replace(/\r?\n$/, '')
}

function identity(path: string): string {
  const resolved = realpathSync(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Inspect physical Git identity without scanning or hashing worktree files. */
export function inspectWorkspaceIdentity(workspace: string): Pick<Candidate, 'root' | 'git_dir' | 'common_dir'> {
  const root = identity(workspace)
  if (identity(line(root, ['rev-parse', '--show-toplevel'])) !== root) throw new Error('Workspace must be a Git repository root.')
  return {
    root,
    git_dir: identity(line(root, ['rev-parse', '--absolute-git-dir'])),
    common_dir: identity(resolve(root, line(root, ['rev-parse', '--git-common-dir']))),
  }
}

function missing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mode === b.mode && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function validateFilePath(root: string, path: string): string | null {
  const segments = path.split('/')
  if (!path || path.includes('\0') || (process.platform === 'win32' && /[\\:]/.test(path))
    || isAbsolute(path) || segments.some(part => !part || part === '..' || part === '.')) {
    throw new Error(`Unsafe candidate path: ${JSON.stringify(path)}`)
  }
  const absolute = resolve(root, path)
  const rel = relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Candidate path escaped workspace.')
  let current = root
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment)
    try {
      const ancestor = lstatSync(current)
      if (ancestor.isSymbolicLink()) throw new Error(`Unsupported symbolic link or junction ancestor: ${path}`)
      if (!ancestor.isDirectory()) throw new Error(`Unsupported non-directory candidate ancestor: ${path}`)
    }
    catch (error) {
      if (missing(error)) return null
      throw error
    }
  }
  if (identity(dirname(absolute)) !== (process.platform === 'win32' ? dirname(absolute).toLowerCase() : dirname(absolute))) {
    throw new Error(`Candidate ancestor resolves through a link: ${path}`)
  }
  try { lstatSync(absolute) }
  catch (error) {
    if (missing(error)) return null
    throw error
  }
  return absolute
}

function readContent(root: string, path: string, indexMode: string | null, symlinks: boolean, limit: number,
  consume: (bytes: Buffer) => void): BigIntStats {
  const absolute = validateFilePath(root, path)
  if (!absolute) throw new Error('Candidate changed before reading: content is absent.')
  const before = lstatSync(absolute, { bigint: true })
  const physical = before.isSymbolicLink()
  const link = indexMode === '120000'
  if (physical && indexMode === null) throw new Error(`Unsupported untracked symbolic link or junction: ${path}`)
  if (physical && !link) throw new Error(`Unsupported symbolic link replacing a regular index entry: ${path}`)
  if (physical && process.platform === 'win32') throw new Error(`Unsupported Windows native symbolic link or junction: ${path}`)
  if (link && physical !== symlinks) throw new Error(`Candidate link type does not match core.symlinks: ${path}`)
  if (!physical && !before.isFile()) throw new Error(`Unsupported non-regular candidate file: ${path}`)
  if (before.size > BigInt(limit)) throw new Error(`Candidate file size limit exceeded: ${path}`)
  if (physical) {
    const bytes = readlinkSync(absolute, { encoding: 'buffer' })
    if (bytes.length > limit) throw new Error(`Candidate link byte limit exceeded: ${path}`)
    if (validateFilePath(root, path) !== absolute || !sameFile(before, lstatSync(absolute, { bigint: true }))) {
      throw new Error('Candidate link changed during reading.')
    }
    consume(bytes)
    return before
  }
  // Windows lacks O_NOFOLLOW. Identity and ancestor rechecks reduce, but cannot eliminate, path races.
  const fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFile(before, fstatSync(fd, { bigint: true }))) throw new Error('Candidate changed while opening a file.')
    const buffer = Buffer.alloc(64 * 1024)
    let size = 0
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
      size += read
      if (size > limit) throw new Error('Candidate byte limit exceeded.')
      consume(buffer.subarray(0, read))
    }
    if (BigInt(size) !== before.size || validateFilePath(root, path) !== absolute
      || !sameFile(before, fstatSync(fd, { bigint: true })) || !sameFile(before, lstatSync(absolute, { bigint: true }))) {
      throw new Error('Candidate changed during file capture.')
    }
    return before
  }
  finally { closeSync(fd) }
}

function sample(root: string, limits: Required<CandidateLimits>): { body: Omit<Candidate, 'digest'>; symlinks: boolean } {
  const symlinks = symlinkConfig(root)
  const gitDir = identity(line(root, ['rev-parse', '--absolute-git-dir']))
  const commonDir = identity(resolve(root, line(root, ['rev-parse', '--git-common-dir'])))
  const head = line(root, ['rev-parse', '--verify', 'HEAD'])
  const entries = new Map<string, { mode: string | null; oid: string | null }>()
  for (const entry of git(root, ['ls-files', '--stage', '-z', '--full-name']).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const match = /^(\d{6}) ([a-f0-9]+) ([0-3])$/.exec(entry.slice(0, tab))
    if (tab < 0 || !match) throw new Error('Unsupported Git index entry.')
    const [, mode, oid, stage] = match
    if (stage !== '0') throw new Error('Cannot capture an unmerged index.')
    if (mode === '160000') throw new Error('Unsupported submodule in Git index.')
    if (!['100644', '100755', '120000'].includes(mode!)) throw new Error(`Unsupported index mode: ${mode}`)
    entries.set(entry.slice(tab + 1), { mode: mode!, oid: oid! })
  }
  for (const path of git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name']).split('\0').filter(Boolean)) {
    entries.set(path, { mode: null, oid: null })
  }
  if (entries.size > limits.maxFiles) throw new Error('Candidate file count limit exceeded.')

  let total = 0
  const files: CandidateFile[] = []
  for (const [path, index] of [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const kind = index.mode === '120000' ? { kind: 'symlink' as const } : {}
    const absolute = validateFilePath(root, path)
    if (absolute === null) {
      if (index.mode === null) throw new Error('Candidate changed during capture: untracked file disappeared.')
      files.push({ path, index_mode: index.mode, index_oid: index.oid, executable: false, digest: null, ...kind })
      continue
    }
    const hash = createHash('sha256')
    const before = readContent(root, path, index.mode, symlinks,
      Math.min(limits.maxFileBytes, kind.kind ? limits.maxLinkBytes : limits.maxFileBytes), bytes => {
        total += bytes.length
        if (total > limits.maxTotalBytes) throw new Error('Candidate byte limit exceeded.')
        hash.update(bytes)
      })
    files.push({
      path, index_mode: index.mode, index_oid: index.oid,
      executable: kind.kind ? false : process.platform === 'win32' ? index.mode === '100755' : (before.mode & 0o111n) !== 0n,
      digest: hash.digest('hex'),
      ...kind,
    })
  }
  if (symlinkConfig(root) !== symlinks) throw new Error('Candidate core.symlinks changed during capture.')
  return { body: { version: 1, root: identity(root), git_dir: gitDir, common_dir: commonDir, head, files }, symlinks }
}

export function captureCandidate(workspace: string, limits: CandidateLimits = {}): Candidate {
  const resolvedLimits = {
    maxFiles: limits.maxFiles ?? 50_000,
    maxFileBytes: limits.maxFileBytes ?? 64 * 1024 * 1024,
    maxTotalBytes: limits.maxTotalBytes ?? 256 * 1024 * 1024,
    maxLinkBytes: limits.maxLinkBytes ?? maxLinkBytes,
  }
  if (Object.values(resolvedLimits).some(value => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error('Candidate limits must be positive safe integers.')
  }
  const root = identity(workspace)
  if (identity(line(root, ['rev-parse', '--show-toplevel'])) !== root) throw new Error('Workspace must be a Git repository root.')
  const first = sample(root, resolvedLimits)
  const second = sample(root, resolvedLimits)
  const serialized = JSON.stringify(first.body)
  if (first.symlinks !== second.symlinks || serialized !== JSON.stringify(second.body)) {
    throw new Error('Candidate changed during capture; yield writes and retry.')
  }
  return { ...first.body, digest: createHash('sha256').update(serialized).digest('hex') }
}

/** Return bounded file bytes or opaque link text, never the link target's content. */
export function readCandidateFile(candidate: Candidate, file: CandidateFile, maxBytes = 16 * 1024 * 1024): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Candidate content limit must be a positive safe integer.')
  validateKind(file)
  if (!file.digest) throw new Error('Candidate content is absent.')
  const symlinks = file.kind === 'symlink' ? symlinkConfig(candidate.root) : false
  const chunks: Buffer[] = []
  readContent(candidate.root, file.path, file.index_mode, symlinks, maxBytes,
    bytes => chunks.push(Buffer.from(bytes)))
  const content = Buffer.concat(chunks)
  if ((file.kind === 'symlink' && symlinkConfig(candidate.root) !== symlinks)
    || createHash('sha256').update(content).digest('hex') !== file.digest) {
    throw new Error('Candidate file changed during reading.')
  }
  return content
}
