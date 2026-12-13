/** The caller's view is stale (a revision, status or snapshot moved): re-read and decide again. */
export class ConflictError extends Error {
  readonly code: string = 'conflict'
}

/** The addressed record does not exist. */
export class NotFoundError extends Error {
  readonly code: string = 'not_found'
}
