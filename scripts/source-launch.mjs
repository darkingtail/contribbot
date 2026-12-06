// Shared source-only startup for every contribbot entry point that runs from a checkout:
// the MCP server (scripts/dev-mcp.mjs), the Todo execution helper and the Consult Runner
// (the launchers under skills/*/scripts). It loads TypeScript source in the current process
// and never falls back to dist, PATH or the network.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire, register as registerModule } from 'node:module'
import { pathToFileURL } from 'node:url'

export const SOURCE_TARGETS = Object.freeze({
  mcp: { label: 'MCP server', packageDir: 'packages/mcp', packageName: 'contribbot-mcp', entry: 'src/mcp/index.ts' },
  execution: { label: 'Execution helper', packageDir: 'packages/mcp', packageName: 'contribbot-mcp', entry: 'src/cli/execution.ts' },
  runner: { label: 'Runner helper', packageDir: 'packages/runner', packageName: 'contribbot-runner', entry: 'src/cli.ts' },
})

const isFile = file => {
  try { return fs.statSync(file).isFile() }
  catch { return false }
}

/** Root marker check that launchers run before importing anything from a candidate checkout. */
export function isSourceCheckout(repo) {
  try { return JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).name === 'contribbot' }
  catch { return false }
}

export function notCheckoutError(label) {
  return new Error(`${label} is not inside a contribbot source checkout. Use a source-linked Skill or the checkout's own scripts. No fallback was executed.`)
}

export function resolveSource(repo, targetName) {
  const target = SOURCE_TARGETS[targetName]
  if (!target) throw new Error(`Unknown source target: ${targetName}`)
  repo = path.resolve(repo)
  const packageDir = path.join(repo, target.packageDir)
  const packagePath = path.join(packageDir, 'package.json')
  let packageName
  try { packageName = JSON.parse(fs.readFileSync(packagePath, 'utf8')).name }
  catch { packageName = undefined }
  if (!isSourceCheckout(repo) || packageName !== target.packageName) throw notCheckoutError(target.label)
  const entry = path.join(packageDir, target.entry)
  const tsconfig = path.join(packageDir, 'tsconfig.json')
  const sourceHook = path.join(repo, 'scripts/source-condition.mjs')
  for (const [kind, file] of [['source entry', entry], ['source tsconfig', tsconfig], ['source resolver', sourceHook]]) {
    if (!isFile(file)) {
      throw new Error(`Missing ${target.label} ${kind}: ${file}. Restore the current checkout; dist is never used.`)
    }
  }
  let api
  try {
    if (!isFile(path.join(packageDir, 'node_modules/tsx/package.json'))) throw new Error('Missing local tsx')
    api = createRequire(packagePath).resolve('tsx/esm/api')
  }
  catch {
    throw new Error(`${target.label} dependencies unavailable in ${repo}. Run pnpm install in that checkout. No dist, PATH or network fallback was executed.`)
  }
  return { mode: 'source', target: targetName, repo, entry, tsconfig, api, sourceHook }
}

/** Runs the entry in this process, keeping its cwd, stdin, PID and literal arguments. */
export async function runSource(runtime) {
  registerModule(pathToFileURL(runtime.sourceHook))
  const { register } = await import(pathToFileURL(runtime.api).href)
  register({ tsconfig: runtime.tsconfig })
  process.argv[1] = runtime.entry
  await import(pathToFileURL(runtime.entry).href)
}
