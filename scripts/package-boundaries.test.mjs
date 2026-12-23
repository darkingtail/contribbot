import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ts = createRequire(resolve(root, 'package.json'))('typescript')
const packages = new Map(readdirSync(resolve(root, 'packages'), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name !== 'agent')
  .map(entry => {
    const directory = resolve(root, 'packages', entry.name)
    const manifest = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'))
    return [manifest.name, { directory, manifest }]
  }))

function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name)
    if (['__fixtures__', 'test', 'node_modules', 'dist'].includes(entry.name)) return []
    if (entry.isDirectory()) return sources(path)
    return /\.(?:ts|mjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : []
  })
}

function imports(text, file = 'fixture.ts') {
  const values = []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
      && ts.isStringLiteralLike(node.moduleSpecifier)) values.push(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) values.push(node.arguments[0].text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return values
}

function packageForImport(specifier, file) {
  if (specifier.startsWith('.')) {
    const target = resolve(dirname(file), specifier)
    return [...packages].find(([, value]) => {
      const path = relative(value.directory, target)
      return path !== '..' && !path.startsWith('../') && !path.startsWith('..\\')
        && !/^(?:[A-Za-z]:|\/)/.test(path)
    })?.[0]
  }
  return [...packages.keys()].find(name => specifier === name || specifier.startsWith(`${name}/`))
}

function graph(fromSources) {
  return new Map([...packages].map(([name, { directory, manifest }]) => {
    const edges = new Set(Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.devDependencies })
      .filter(dependency => packages.has(dependency)))
    if (fromSources) {
      for (const file of sources(resolve(directory, 'src'))) {
        for (const specifier of imports(readFileSync(file, 'utf8'), file)) {
          const target = packageForImport(specifier, file)
          if (target && target !== name) edges.add(target)
        }
      }
    }
    return [name, edges]
  }))
}

function dependencyPath(graph, from, forbidden, path = []) {
  if (path.includes(from)) return null
  const next = [...path, from]
  if (forbidden.has(from)) return next
  for (const target of graph.get(from) ?? []) {
    const found = dependencyPath(graph, target, forbidden, next)
    if (found) return found
  }
  return null
}

test('boundary parser covers static, type, re-export, dynamic and require imports', () => {
  assert.deepEqual(imports(`
    import type { T } from 'type-dependency';
    export { T } from 'export-dependency';
    import 'side-effect';
    await import('dynamic-dependency');
    require('require-dependency');
    const example = "import('not-an-import')";
  `), ['type-dependency', 'export-dependency', 'side-effect', 'dynamic-dependency', 'require-dependency'])
  const edges = new Map([['mcp', new Set(['adapter'])], ['adapter', new Set(['runtime'])]])
  assert.deepEqual(dependencyPath(edges, 'mcp', new Set(['runtime'])), ['mcp', 'adapter', 'runtime'])
})

// The local app API package (docs/plans/2026-12-05-local-app-api-design.md) is a thin HTTP
// shell over core. Its rule applies as soon as packages/app-server exists.
const APP_SERVER = 'contribbot-app-server'

for (const [name, forbidden] of [
  ['contribbot-mcp', ['contribbot-runner', 'contribbot-agent-runtime', APP_SERVER]],
  ['contribbot-core', ['contribbot-mcp', 'contribbot-runner', 'contribbot-agent-runtime', APP_SERVER]],
  ['contribbot-agent-runtime', ['contribbot-mcp', 'contribbot-core', 'contribbot-runner', APP_SERVER]],
  ['contribbot-runner', ['contribbot-mcp', APP_SERVER]],
  ['contribbot-platform', ['contribbot-mcp', 'contribbot-core', 'contribbot-runner', 'contribbot-agent-runtime', APP_SERVER]],
  [APP_SERVER, ['contribbot-mcp', 'contribbot-runner', 'contribbot-agent-runtime']],
]) {
  test(`${name} obeys the approved transitive manifest and source boundaries`, () => {
    for (const sourceGraph of [false, true]) {
      const violation = dependencyPath(graph(sourceGraph), name, new Set(forbidden))
      assert.equal(violation, null, `${sourceGraph ? 'source + manifest' : 'manifest'}: ${violation?.join(' -> ')}`)
    }
  })
}

test('the data-view frontend is self-contained: it imports only its own files, never a package', () => {
  // Local app API design §3: the browser reads data only through /api/v1; no Core code ships to it.
  const directory = resolve(root, 'packages/app-server/public')
  for (const name of readdirSync(directory).filter(file => file.endsWith('.js'))) {
    const file = resolve(directory, name)
    for (const specifier of imports(readFileSync(file, 'utf8'), file)) {
      assert.match(specifier, /^\.\/[\w-]+\.js$/, `${file}: ${specifier}`)
    }
  }
})

test('Core imports platform structural types, never the OS implementation', () => {
  for (const file of sources(resolve(root, 'packages/core/src'))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    for (const node of source.statements) {
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier
        || !ts.isStringLiteralLike(node.moduleSpecifier)
        || !node.moduleSpecifier.text.startsWith('contribbot-platform')) continue
      assert.equal(node.moduleSpecifier.text, 'contribbot-platform/types', file)
      assert.equal(ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly, true, file)
    }
  }
})

test('Runner tests are executable without building or importing the MCP service', () => {
  const { directory, manifest } = packages.get('contribbot-runner')
  assert.doesNotMatch(manifest.scripts.test, /contribbot-mcp/)
  for (const entry of readdirSync(resolve(directory, 'test'))) {
    if (!entry.endsWith('.mjs')) continue
    const file = resolve(directory, 'test', entry)
    for (const specifier of imports(readFileSync(file, 'utf8'), file)) {
      assert.notEqual(packageForImport(specifier, file), 'contribbot-mcp', file)
    }
  }
})

test('Runner composes domain requests without selecting native Provider mechanics', () => {
  for (const file of sources(resolve(root, 'packages/runner/src'))) {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /['"](?:claude|codex)['"]/, file)
    assert.doesNotMatch(source, /\b(?:nativeBindings|advisorEnvironment|probeCodexReadonly|mkdtempSync)\b/, file)
  }
})

test('Core knows neither Orca nor a concrete Agent; Orca stays inside the Runner adapter', () => {
  for (const file of sources(resolve(root, 'packages/core/src'))) {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /\borca/i, file)
    assert.doesNotMatch(source, /['"](?:claude|codex)['"]/, file)
  }
  const { directory } = packages.get('contribbot-runner')
  for (const file of sources(resolve(directory, 'src'))) {
    const local = relative(directory, file).replaceAll('\\', '/')
    if (local.startsWith('src/orca/') || local === 'src/cli.ts') continue
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\borca/i, file)
  }
})

test('the app-server directory carries the name its boundary rule is keyed on', () => {
  const directory = resolve(root, 'packages/app-server')
  let manifest
  try { manifest = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  assert.equal(manifest.name, APP_SERVER)
})

// Package boundary design D1 (docs/plans/2026-12-06-package-boundary-design.md §3.2):
// core never talks to GitHub or any other remote. MCP performs remote calls and hands the data to core.
test('Core stays offline: no network dependencies, network modules, fetch or remote CLIs', () => {
  const { manifest } = packages.get('contribbot-core')
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(), ['contribbot-platform', 'yaml', 'zod'],
    'core runtime dependencies are an allowlist; adding one is a boundary decision')
  const networkModules = /^(?:node:)?(?:http|https|http2|tls|dgram|dns)(?:\/|$)|^(?:undici|ofetch|node-fetch|axios|got|ky)(?:\/|$)|^@octokit\//
  const pureNet = new Set(['isIP', 'isIPv4', 'isIPv6'])
  for (const file of sources(resolve(root, 'packages/core/src'))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
        && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text
        assert.doesNotMatch(specifier, networkModules, file)
        if (/^(?:node:)?net$/.test(specifier)) {
          const names = ts.isImportDeclaration(node) && node.importClause?.namedBindings
            && ts.isNamedImports(node.importClause.namedBindings)
            ? node.importClause.namedBindings.elements.map(element => (element.propertyName ?? element.name).text)
            : null
          assert.ok(names && !node.importClause.name && names.every(name => pureNet.has(name)),
            `${file}: node:net is allowed only for address parsing (${[...pureNet].join(', ')})`)
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression
        const name = ts.isIdentifier(callee) ? callee.text
          : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
        assert.notEqual(name, 'fetch', `${file}: core must not fetch`)
        const program = node.arguments[0]
        if (program && ts.isStringLiteralLike(program)) {
          assert.ok(!['gh', 'glab', 'curl', 'wget'].includes(program.text), `${file}: core must not run ${program.text}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
})
