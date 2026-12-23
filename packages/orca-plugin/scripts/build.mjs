import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Assembles the folder Orca loads. The data view is copied from packages/app-server/public, so
// there is one frontend; only two tags are added to its index.html.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const frontend = resolve(packageRoot, '../app-server/public')

function insertBefore(html, marker, tag) {
  if (html.split(marker).length !== 2) throw new Error(`Expected exactly one ${marker} in the data view's index.html.`)
  return html.replace(marker, `${tag}\n    ${marker}`)
}

export function build({ output = join(packageRoot, 'dist'), dataRoot } = {}) {
  if (dataRoot !== undefined && !isAbsolute(dataRoot)) throw new Error('--data-root must be an absolute path.')
  rmSync(output, { recursive: true, force: true })
  mkdirSync(output, { recursive: true })
  for (const name of ['app.js', 'view.js', 'styles.css']) copyFileSync(join(frontend, name), join(output, name))
  for (const name of ['worker.mjs', 'bridge.js', 'panel.css']) copyFileSync(join(packageRoot, 'src', name), join(output, name))
  copyFileSync(join(packageRoot, 'orca-plugin.json'), join(output, 'orca-plugin.json'))
  let html = readFileSync(join(frontend, 'index.html'), 'utf8')
  html = insertBefore(html, '</head>', '<link rel="stylesheet" href="/panel.css" />')
  html = insertBefore(html, '<script type="module" src="/app.js"></script>', '<script src="/bridge.js"></script>')
  writeFileSync(join(output, 'index.html'), html)
  if (dataRoot !== undefined) writeFileSync(join(output, 'data-root.json'), `${JSON.stringify({ dataRoot })}\n`)
  return output
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'data-root': { type: 'string' } } })
  console.log(build({ dataRoot: values['data-root'] }))
}
