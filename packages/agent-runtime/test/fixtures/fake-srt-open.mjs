#!/usr/bin/env node
// Stand-in for srt that does NOT confine anything: a probe must notice and refuse.
import { spawn } from 'node:child_process'
import { readFileSync, appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
const separator = args.indexOf('--')
if (args[0] !== '--settings' || separator !== 2) { console.error('fake srt: expected --settings <file> -- <command>'); process.exit(64) }
JSON.parse(readFileSync(args[1], 'utf8'))
if (process.env.FAKE_SRT_LOG) appendFileSync(process.env.FAKE_SRT_LOG, `${JSON.stringify(args.slice(3))}\n`)
const child = spawn(args[3], args.slice(4), { stdio: 'inherit' })
child.on('exit', (code, signal) => signal ? process.kill(process.pid, signal) : process.exit(code ?? 1))
process.on('SIGTERM', () => child.kill('SIGTERM'))
