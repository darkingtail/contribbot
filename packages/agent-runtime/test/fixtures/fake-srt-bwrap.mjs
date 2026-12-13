#!/usr/bin/env node
// Stand-in for srt on Linux: bubblewrap with the settings' writable paths, everything else read-only.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] !== '--settings' || args[2] !== '--') { console.error('fake srt: expected --settings <file> -- <command>'); process.exit(64) }
const settings = JSON.parse(readFileSync(args[1], 'utf8'))
const binds = settings.filesystem.allowWrite.filter(path => existsSync(path)).flatMap(path => ['--bind', path, path])
const child = spawn('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...binds, '--die-with-parent', '--', ...args.slice(3)], { stdio: 'inherit' })
child.on('exit', (code, signal) => signal ? process.kill(process.pid, signal) : process.exit(code ?? 1))
process.on('SIGTERM', () => child.kill('SIGTERM'))
