import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

try {
  const repo = path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), '..')
  const { resolveSource, runSource } = await import(pathToFileURL(path.join(repo, 'scripts/source-launch.mjs')).href)
  await runSource(resolveSource(repo, 'mcp'))
}
catch (error) {
  // stdout belongs exclusively to MCP JSON-RPC.
  console.error(`[contribbot] Source MCP startup failed; no dist fallback: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
