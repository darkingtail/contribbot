import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertNoSymlinks, validatePathSegment } from '../storage/paths.js'
import { safeWriteFileSync } from '../storage/files.js'
import { withTodoLock } from '../todo/lock.js'

export interface PatrolRunInput {
  runId: string
  report: string
  snapshot: unknown
  analysis: unknown
  trace: unknown[]
  run?: unknown
  actions?: unknown[]
}

export interface PatrolRunPaths {
  runDir: string
  reportPath: string
  latestReportPath: string
}

export interface StoredPatrolRun {
  report: string
  snapshot: unknown
  analysis: unknown
  trace: unknown[]
  run: unknown
  actions: unknown[]
}

/** What the latest-run pointer says; `not_run` when no patrol has been recorded. */
export interface LatestPatrolRun {
  runId: string | null
  status: string
  report: string
  recordedAt: string | null
}

function isPathSegment(value: string): boolean {
  try { return validatePathSegment(value) === value }
  catch { return false }
}

function readOptionalText(path: string): string | null {
  assertNoSymlinks(path)
  try { return readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Patrol run records under `<project>/patrol/`. A run writes several files and moves the
 * `latest.*` pointer; it does so under the project lock that Todo writes use, so two
 * recorders never collide on the same temporary file.
 */
export class PatrolStore {
  private baseDir: string

  constructor(baseDir: string) {
    this.baseDir = baseDir
  }

  writeRun(input: PatrolRunInput): PatrolRunPaths {
    const runId = validatePathSegment(input.runId)
    return withTodoLock(this.baseDir, () => this.writeRunUnlocked(runId, input))
  }

  private writeRunUnlocked(runId: string, input: PatrolRunInput): PatrolRunPaths {
    const patrolDir = join(this.baseDir, 'patrol')
    const runDir = join(patrolDir, 'runs', runId)
    this.ensureDir(runDir)

    const reportPath = join(runDir, 'report.md')
    safeWriteFileSync(reportPath, input.report)
    safeWriteFileSync(join(runDir, 'snapshot.json'), `${JSON.stringify(input.snapshot, null, 2)}\n`)
    safeWriteFileSync(join(runDir, 'analysis.json'), `${JSON.stringify(input.analysis, null, 2)}\n`)
    safeWriteFileSync(join(runDir, 'trace.json'), `${JSON.stringify(input.trace, null, 2)}\n`)
    if (input.run !== undefined) safeWriteFileSync(join(runDir, 'run.json'), `${JSON.stringify(input.run, null, 2)}\n`)
    if (input.actions !== undefined) safeWriteFileSync(join(runDir, 'actions.json'), `${JSON.stringify(input.actions, null, 2)}\n`)

    const latestReportPath = join(patrolDir, 'latest.md')
    safeWriteFileSync(latestReportPath, input.report)
    safeWriteFileSync(join(patrolDir, 'latest.json'), `${JSON.stringify({
      run_id: runId,
      recorded_at: new Date().toISOString(),
      report: `runs/${runId}/report.md`,
      status: typeof input.run === 'object' && input.run !== null && 'status' in input.run
        ? (input.run as { status: unknown }).status
        : undefined,
    }, null, 2)}\n`)

    return { runDir, reportPath, latestReportPath }
  }

  readRun(inputRunId: string): StoredPatrolRun {
    const runId = validatePathSegment(inputRunId)
    const runDir = join(this.baseDir, 'patrol', 'runs', runId)
    const required = ['report.md', 'snapshot.json', 'analysis.json', 'trace.json', 'run.json', 'actions.json']
    const missing = required.filter(file => !existsSync(join(runDir, file)))
    if (missing.length) throw new Error(`Patrol run "${runId}" is incomplete or missing: ${missing.join(', ')}`)
    return {
      report: readFileSync(join(runDir, 'report.md'), 'utf-8'),
      snapshot: JSON.parse(readFileSync(join(runDir, 'snapshot.json'), 'utf-8')),
      analysis: JSON.parse(readFileSync(join(runDir, 'analysis.json'), 'utf-8')),
      trace: JSON.parse(readFileSync(join(runDir, 'trace.json'), 'utf-8')) as unknown[],
      run: JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf-8')),
      actions: JSON.parse(readFileSync(join(runDir, 'actions.json'), 'utf-8')) as unknown[],
    }
  }

  /**
   * The run `latest.json` points at, with its report. Throws on unreadable or invalid
   * records so callers can report a problem instead of showing an empty patrol.
   * Records written before `latest.json` existed fall back to `latest.md` with status `unknown`.
   */
  readLatest(): LatestPatrolRun {
    const patrolDir = join(this.baseDir, 'patrol')
    const content = readOptionalText(join(patrolDir, 'latest.json'))
    if (content === null) {
      const report = readOptionalText(join(patrolDir, 'latest.md'))
      return { runId: null, status: report === null ? 'not_run' : 'unknown', report: report ?? '', recordedAt: null }
    }
    const latest = JSON.parse(content) as Record<string, unknown> | null
    const runId = latest && typeof latest === 'object' && !Array.isArray(latest) ? latest.run_id : undefined
    const status = latest?.status
    const recordedAt = latest?.recorded_at
    if (typeof runId !== 'string' || !isPathSegment(runId)
      || (status !== undefined && (typeof status !== 'string' || !status.trim()))
      || (recordedAt !== undefined && (typeof recordedAt !== 'string' || !Number.isFinite(Date.parse(recordedAt))))) {
      throw new Error(`Invalid patrol latest.json metadata in ${patrolDir}.`)
    }
    // The report location is derived from a validated run ID, never from a stored path.
    const report = readOptionalText(join(patrolDir, 'runs', runId, 'report.md'))
    if (report === null) throw new Error(`Patrol report missing for run ${runId}.`)
    return { runId, status: status ?? 'unknown', report, recordedAt: recordedAt ?? null }
  }

  private ensureDir(dir: string): void {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  }
}
