import { ConflictError, NotFoundError } from '../storage/errors.js'

/** The caller's view of the Todo is stale: re-read it and decide again. Not a validation error. */
export class TodoConflictError extends ConflictError {}

/** No active or archived Todo has this stable id. */
export class TodoNotFoundError extends NotFoundError {}
