import { lstatSync, watch, type FSWatcher } from 'node:fs'
import { sep } from 'node:path'

// Local app API design §6: MCP writes the YAML files directly, so the app server learns of
// changes by watching `<data>/projects/v1/`. The event is only a hint; clients re-read.

export interface ProjectChanged {
  type: 'project_changed'
  digest: string
  files: string[]
}

export interface ChangeWatcherOptions {
  directory: string
  onChange: (events: ProjectChanged[]) => void
  /** Quiet period that ends a burst of changes. */
  debounceMs?: number
  /** Longest a burst may delay its event, so a steady stream still reports within a second. */
  maxWaitMs?: number
  /** How often to look for the projects directory when it does not exist yet. */
  retryMs?: number
}

function isDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  }
  catch { return false }
}

export class ChangeWatcher {
  private watcher: FSWatcher | null = null
  private retry: NodeJS.Timeout | null = null
  private quiet: NodeJS.Timeout | null = null
  private deadline: NodeJS.Timeout | null = null
  private pending = new Map<string, Set<string>>()
  private closed = false

  private readonly options: ChangeWatcherOptions

  constructor(options: ChangeWatcherOptions) {
    this.options = options
  }

  start(): void {
    if (this.closed || this.watcher) return
    if (!isDirectory(this.options.directory)) {
      this.retry = setTimeout(() => { this.retry = null; this.start() }, this.options.retryMs ?? 2000)
      this.retry.unref()
      return
    }
    this.watcher = watch(this.options.directory, { recursive: true }, (_event, name) => {
      if (name) this.record(name.toString())
    })
    this.watcher.on('error', () => {
      // The directory went away (for example a data reset); wait for it to come back.
      this.watcher?.close()
      this.watcher = null
      this.start()
    })
  }

  private record(name: string): void {
    const [digest, ...rest] = name.split(sep)
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) return
    const file = rest.join('/')
    // Atomic writes go through `<file>.tmp`, and the rename that follows reports the real name.
    // `.locks/` holds the cross-process Todo lock tickets: no data changes there.
    if (file.endsWith('.tmp') || file === '.locks' || file.startsWith('.locks/')) return
    const files = this.pending.get(digest) ?? new Set<string>()
    if (file) files.add(file)
    this.pending.set(digest, files)
    if (this.quiet) clearTimeout(this.quiet)
    this.quiet = setTimeout(() => this.flush(), this.options.debounceMs ?? 300)
    this.deadline ??= setTimeout(() => this.flush(), this.options.maxWaitMs ?? 800)
  }

  private flush(): void {
    if (this.quiet) clearTimeout(this.quiet)
    if (this.deadline) clearTimeout(this.deadline)
    this.quiet = null
    this.deadline = null
    if (!this.pending.size) return
    const events = [...this.pending].map(([digest, files]) => ({
      type: 'project_changed' as const, digest, files: [...files].sort(),
    }))
    this.pending.clear()
    this.options.onChange(events)
  }

  close(): void {
    this.closed = true
    for (const timer of [this.retry, this.quiet, this.deadline]) if (timer) clearTimeout(timer)
    this.watcher?.close()
    this.watcher = null
    this.pending.clear()
  }
}
