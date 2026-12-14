import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertNoSymlinks } from '../dist/storage/paths.js'

const kind = process.platform === 'win32' ? 'junction' : 'dir'

function withEnv(values, run) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  try { return run() }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('links above the home and temporary folders are allowed, links inside contribbot data are not', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contribbot-paths-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // Like macOS /var -> /private/var: the temporary and home folders are reached through a link.
  const real = join(root, 'private')
  const alias = join(root, 'var')
  mkdirSync(join(real, 'T', 'home'), { recursive: true })
  mkdirSync(join(real, 'outside'))
  symlinkSync(real, alias, kind)
  const temp = join(alias, 'T')
  const home = join(temp, 'home')
  withEnv({ TMPDIR: temp, TEMP: temp, TMP: temp, HOME: home, USERPROFILE: home }, () => {
    assertNoSymlinks(join(home, '.contribbot', 'projects', 'v1', 'x', 'config.yaml'))
    assertNoSymlinks(join(temp, 'workspace', 'file'))
    // A link inside the data folder still fails, even when it points somewhere harmless-looking.
    mkdirSync(join(real, 'T', 'home', '.contribbot'))
    symlinkSync(join(real, 'outside'), join(home, '.contribbot', 'sync'), kind)
    assert.throws(() => assertNoSymlinks(join(home, '.contribbot', 'sync', 'v1.md')), /symbolic link: .*sync/)
    // A link elsewhere that is not above home or temp still fails.
    symlinkSync(join(real, 'outside'), join(root, 'elsewhere'), kind)
    assert.throws(() => assertNoSymlinks(join(root, 'elsewhere', 'file')), /symbolic link/)
  })
})

test('operating-system links owned by root are allowed', { skip: process.platform === 'win32' }, t => {
  const candidates = ['/var', '/tmp', '/bin', '/lib', '/etc']
  const system = candidates.find(path => {
    try { return lstatSync(path).isSymbolicLink() && lstatSync(path).uid === 0 }
    catch { return false }
  })
  if (!system) return t.skip('no root-owned link at the filesystem root on this machine')
  withEnv({ HOME: '/nonexistent-home', TMPDIR: '/nonexistent-temp' }, () => {
    assertNoSymlinks(join(system, 'contribbot-paths-probe'))
  })
})
