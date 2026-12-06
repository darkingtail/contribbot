// Todo execution helper for a source-linked Skill. The checkout is found from this file's
// real path, never from cwd; startup itself lives in the checkout's scripts/source-launch.mjs.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const launcher = fs.realpathSync(fileURLToPath(import.meta.url))
const repo = path.resolve(path.dirname(launcher), '../../..')
const shared = path.join(repo, 'scripts/source-launch.mjs')

// Checked before importing anything from the candidate directory.
function insideCheckout() {
  try {
    return JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).name === 'contribbot'
      && fs.statSync(shared).isFile()
  }
  catch { return false }
}

async function main() {
  try {
    if (!insideCheckout()) {
      throw new Error('Execution helper is not inside a contribbot source checkout. Use a source-linked todo Skill. No fallback was executed.')
    }
    const { resolveSource, runSource } = await import(pathToFileURL(shared).href)
    await runSource(resolveSource(repo, 'execution'))
  }
  catch (error) {
    console.log(JSON.stringify({
      schema_version: 1,
      error: { code: 'dev_execution_unavailable', message: error instanceof Error ? error.message : String(error) },
    }))
    process.exitCode = 1
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === launcher) {
  await main()
}
