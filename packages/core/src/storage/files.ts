import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

/**
 * Atomically replace a file: write `<path>.tmp` exclusively, then rename over the target.
 * Concurrent writers of the same file must hold the project lock (`withTodoLock`).
 */
export function safeWriteFileSync(filePath: string, content: string): void {
  const temporary = `${filePath}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(fd, content, 'utf8') }
    finally { closeSync(fd) }
    renameSync(temporary, filePath)
  }
  catch (error) {
    try { unlinkSync(temporary) }
    catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], `Failed to write and clean up ${filePath}`)
      }
    }
    throw error
  }
}
