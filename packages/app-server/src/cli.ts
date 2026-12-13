#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { DEFAULT_PORT, startAppServer } from './server.js'
import { serverRecordPath } from './state.js'

const USAGE = `Usage: contribbot-app serve [--port <n>]

Starts the local app API on 127.0.0.1 (default port ${DEFAULT_PORT}).
Prints a one-time login URL for a browser; other clients read the token from
${serverRecordPath()} and send Authorization: Bearer <token>.`

async function main(argv: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { port: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  if (positionals.length !== 1 || positionals[0] !== 'serve') throw new Error(USAGE)
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${values.port}`)

  const server = await startAppServer({ port })
  console.log(`contribbot app server ${server.url}`)
  console.log(`Sign in once (single use): ${server.loginUrl}`)
  console.log(`Token for other clients: ${serverRecordPath()}`)
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    void server.close().then(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
