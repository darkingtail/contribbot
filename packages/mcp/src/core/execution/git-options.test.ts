import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { readOnlyGitOptions, requireAttributeSourceGit } from './git-options.js'

it('passes --no-lazy-fetch only to a Git that knows it (Apple Git 2.39 rejects the whole command)', () => {
  expect(readOnlyGitOptions(true)).toEqual(['--no-optional-locks', '--no-lazy-fetch', '--no-replace-objects', '-c', 'core.fsmonitor=false'])
  expect(readOnlyGitOptions(false)).toEqual(['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false'])
})

it('the options chosen for the installed Git are accepted by it', () => {
  const result = spawnSync('git', [...readOnlyGitOptions(), '--version'], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
})

it('conversion-based delivery checks refuse Git older than 2.42 with a clear reason', () => {
  expect(() => requireAttributeSourceGit([2, 39])).toThrow(/Git 2\.42 or newer.*found 2\.39/)
  expect(() => requireAttributeSourceGit(null)).toThrow(/found unknown/)
  expect(() => requireAttributeSourceGit([2, 42])).not.toThrow()
  expect(() => requireAttributeSourceGit([3, 0])).not.toThrow()
})
