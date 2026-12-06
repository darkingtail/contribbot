import * as fs from 'node:fs'

export const stat = (file) => {
  try { return fs.lstatSync(file) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

export const read = (file) => stat(file) ? fs.readFileSync(file, 'utf8') : null

export function refuseLinkedConfig(configPath) {
  if (stat(configPath)?.isSymbolicLink()) {
    throw new Error(`Config is a symlink; update its owner explicitly: ${configPath}`)
  }
}
