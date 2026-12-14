// One command for the checks that must run on the user's own machine (1.0 exit conditions 2 and 6,
// Provider P1/P2): environment, the automated suite, `provider inspect` for every profile and role,
// and the legacy agent.json backend. Writes one Markdown report under docs/progress/ (git-ignored).
// It never commits, pushes, changes configuration or touches a real repository. Real model calls
// (one synthetic Consult per advisor profile) run only with --real-calls.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

export const ROLES = ['advisor', 'analyst', 'worker']

export const CHECKS = [
  { id: 'typecheck', args: ['-s', 'typecheck'], note: '退出条件 6' },
  { id: 'test', args: ['-s', 'test'], note: '退出条件 6：包边界、dev-setup、data-reset、各包' },
  { id: 'agent:test', args: ['-s', 'agent:test'], note: '退出条件 6：Python' },
  { id: 'test:execution-smoke', args: ['-s', 'test:execution-smoke'], note: '退出条件 6' },
]

// Managed execution compares converted content only with Git 2.42+ (`git var GIT_ATTR_*`). Older Git
// (Apple Git 2.39 on macOS) still works; those checks just report "not observed". Not a failure.
export const GIT_NOTE = '低于 2.42：受管执行比对换行等转换后的内容时会如实报「无法确认」；想要完整比对可装 Homebrew git'
export function gitConversionSupported(version) {
  const match = /(\d+)\.(\d+)/.exec(version)
  return Boolean(match) && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 42))
}

const TOOLS = [
  ['os', 'uname', ['-sm']],
  ['node', 'node', ['--version']],
  ['pnpm', 'pnpm', ['--version']],
  ['uv', 'uv', ['--version']],
  ['srt', 'srt', ['--version']],
  ['git', 'git', ['--version']],
  ['git HEAD', 'git', ['rev-parse', '--short', 'HEAD']],
  ['git branch', 'git', ['branch', '--show-current']],
  ['uncommitted files', 'git', ['status', '--porcelain']],
]

export const MIN_NODE = [22, 18, 0]

/** app-server and runner declare `node >= 22.18.0`. */
export function nodeSupported(version) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number)
  if (!parts) return false
  for (let index = 0; index < 3; index++) if (parts[index] !== MIN_NODE[index]) return parts[index] > MIN_NODE[index]
  return true
}

export function defaultRun(command, args, options = {}) {
  const started = Date.now()
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
  return {
    status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
    missing: result.error?.code === 'ENOENT', ms: Date.now() - started,
  }
}

/** Profile ids and role choices from providers.yaml; a missing or unreadable file is reported, not thrown. */
export function readProviders(home) {
  const file = path.join(home, '.contribbot', 'providers.yaml')
  if (!fs.existsSync(file)) return { file, profiles: [], roles: {}, problem: 'providers.yaml 不存在' }
  try {
    const data = parse(fs.readFileSync(file, 'utf8'), { maxAliasCount: 0 }) ?? {}
    return { file, profiles: Object.keys(data.profiles ?? {}), roles: data.roles ?? {}, problem: null }
  }
  catch (error) { return { file, profiles: [], roles: {}, problem: `读不了：${error.message}` } }
}

export function legacyBackend(home) {
  const file = path.join(home, '.contribbot', 'agent.json')
  if (!fs.existsSync(file)) return { file, status: 'pass', detail: '没有这个文件' }
  try {
    const backend = JSON.parse(fs.readFileSync(file, 'utf8')).backend
    return backend === 'codex'
      ? { file, status: 'fail', detail: '`"backend": "codex"` 已不再支持，改成 `"provider"`' }
      : { file, status: 'pass', detail: `backend: ${backend ?? '(未设置)'}` }
  }
  catch (error) { return { file, status: 'fail', detail: `读不了：${error.message}` } }
}

function lastJson(stdout) {
  for (const line of stdout.trim().split('\n').reverse()) {
    try { return JSON.parse(line) } catch { /* keep looking */ }
  }
  return null
}

const tail = (text, lines = 12) => text.trim().split('\n').slice(-lines).join('\n')

/** Reads one `provider inspect` reply: satisfied, unsatisfied (and what is missing), or failed. */
export function readInspection(result) {
  const reply = lastJson(result.stdout)
  if (reply?.binding && reply.role_check?.satisfied) {
    const probe = reply.probe?.verified ? '写入探测通过' : `写入探测：${reply.probe?.reason ?? '未知'}`
    return { status: 'pass', detail: `${reply.binding.adapter ?? ''}；${probe}` }
  }
  if (reply?.error?.code === 'role_unsatisfied') {
    const missing = reply.role_check?.missing ?? []
    return { status: 'unsatisfied', detail: missing.length ? missing.join(' ') : reply.error.message }
  }
  const message = reply?.error?.message ?? (tail(result.stderr || result.stdout, 4) || `退出码 ${result.status}`)
  return { status: 'fail', detail: message }
}

export function runVerify({ repo, home = os.homedir(), run = defaultRun, skipChecks = false, realCalls = false, now = new Date() }) {
  const at = { cwd: repo }
  const environment = TOOLS.map(([label, command, args]) => {
    const result = run(command, args, at)
    if (result.missing) return { label, value: '未安装', note: label === 'srt' ? 'P1/P2 需要 srt' : '' }
    const text = result.stdout.trim()
    const value = label === 'uncommitted files' ? String(text ? text.split('\n').length : 0) : (text.split('\n')[0] || `退出码 ${result.status}`)
    const note = label === 'node' && !nodeSupported(value) ? `**需要 ≥ ${MIN_NODE.join('.')}**`
      : label === 'git' && !gitConversionSupported(value) ? GIT_NOTE : ''
    return { label, value, note }
  })

  const checks = skipChecks
    ? CHECKS.map(check => ({ ...check, status: 'skipped', detail: '--skip-checks', ms: 0 }))
    : CHECKS.map((check) => {
        const result = run('pnpm', check.args, at)
        return { ...check, status: result.status === 0 ? 'pass' : 'fail', ms: result.ms ?? 0,
          detail: result.status === 0 ? '' : tail(`${result.stdout}\n${result.stderr}`) }
      })

  const providers = readProviders(home)
  const runner = path.join(repo, 'skills/consult/scripts/contribbot-run.mjs')
  // Patrol validates the analyst's reply against a schema it builds; inspect only needs to know one is
  // used (`--output-schema`, see the runner CLI), so a minimal schema stands in for it.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'contribbot-verify-'))
  const schema = path.join(scratch, 'analysis.schema.json')
  fs.writeFileSync(schema, JSON.stringify({ type: 'object' }))
  let inspections
  try {
    inspections = providers.profiles.flatMap(profile => ROLES.map((role) => {
      const extra = role === 'analyst' ? ['--output-schema', schema] : []
      const result = run(process.execPath, [runner, 'provider', 'inspect', '--profile', profile, '--role', role, ...extra], at)
      return { profile, role, chosen: providers.roles[role] === profile, ...readInspection(result) }
    }))
  }
  finally { fs.rmSync(scratch, { recursive: true, force: true }) }

  const consults = []
  if (realCalls) {
    const built = run('pnpm', ['-s', '--filter', 'contribbot-mcp', 'build'], at)
    for (const { profile } of inspections.filter(item => item.role === 'advisor' && item.status === 'pass')) {
      if (built.status !== 0) { consults.push({ profile, status: 'fail', detail: 'mcp 构建失败' }); continue }
      const result = run(process.execPath, [path.join(repo, 'packages/mcp/scripts/consult-smoke.mjs'), profile], at)
      const reply = lastJson(result.stdout)
      consults.push({ profile, status: result.status === 0 && reply?.phase === 'passed' ? 'pass' : 'fail',
        detail: reply ? JSON.stringify(reply).slice(0, 300) : tail(result.stderr || result.stdout, 4) })
    }
  }

  const legacy = legacyBackend(home)
  const ready = Object.fromEntries(ROLES.map(role => [role,
    inspections.filter(item => item.role === role && item.status === 'pass').map(item => item.profile)]))
  const failed = checks.some(item => item.status === 'fail') || legacy.status === 'fail'
    || environment.some(item => item.label === 'node' && !nodeSupported(item.value))
    || providers.problem !== null || inspections.some(item => item.status === 'fail' || (item.chosen && item.status !== 'pass'))
    || consults.some(item => item.status === 'fail')
  return { at: now.toISOString(), environment, checks, providers, inspections, consults, legacy, ready, failed, realCalls }
}

// Test runners color their output (ANSI escapes); a Markdown table should show plain text.
const plain = value => String(value ?? '').replace(/\u001B\[[0-9;]*[A-Za-z]/g, '')
const cell = value => plain(value).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
const mark = { pass: '通过', fail: '**失败**', unsatisfied: '不满足', skipped: '跳过' }

export function renderReport(result) {
  const lines = [`# 本机验证报告（${result.at}）`, '',
    '由 `pnpm verify:local` 生成，不进 git。只读检查：不提交、不推送、不改配置、不碰真实仓库。', '',
    `结论：${result.failed ? '**有失败项**，见下方' : '全部通过'}`, '',
    '## 环境', '', '| 项 | 值 | 备注 |', '| --- | --- | --- |',
    ...result.environment.map(item => `| ${item.label} | ${cell(item.value)} | ${cell(item.note)} |`), '',
    '## 自动化检查（退出条件 6）', '', '| 命令 | 结果 | 用时 | 备注 |', '| --- | --- | --- | --- |',
    ...result.checks.map(item => `| \`pnpm ${item.id}\` | ${mark[item.status]} | ${Math.round(item.ms / 1000)}s | ${cell(item.detail || item.note)} |`), '',
    '## 旧配置', '', '| 文件 | 结果 | 备注 |', '| --- | --- | --- |',
    `| \`${result.legacy.file}\` | ${mark[result.legacy.status]} | ${cell(result.legacy.detail)} |`, '',
    '## Provider（P1/P2，退出条件 2）', '']
  if (result.providers.problem) lines.push(`\`${result.providers.file}\`：**${result.providers.problem}**。先按 Provider 设计配置 profile。`, '')
  else {
    lines.push('| Profile | 角色 | 是 roles 里选的 | 结果 | 备注 |', '| --- | --- | --- | --- | --- |',
      ...result.inspections.map(item => `| ${item.profile} | ${item.role} | ${item.chosen ? '是' : ''} | ${mark[item.status]} | ${cell(item.detail)} |`), '',
      '| 角色 | 满足的 profile | 够两个吗 | 备注 |', '| --- | --- | --- | --- |',
      ...ROLES.map(role => `| ${role} | ${result.ready[role].join('、') || '—'} | ${result.ready[role].length >= 2 ? '够' : '**不够**'} | 退出条件 2 要求两个不同的 Agent；两个 profile 可能包的是同一个 Agent，请你确认 |`), '')
  }
  lines.push('## 真实调用', '')
  if (!result.realCalls) lines.push('没有加 `--real-calls`，没做真实模型调用。', '')
  else {
    lines.push('| Profile | Consult smoke | 备注 |', '| --- | --- | --- |',
      ...result.consults.map(item => `| ${item.profile} | ${mark[item.status]} | ${cell(item.detail)} |`), '')
  }
  const analysts = result.ready.analyst.length ? result.ready.analyst : ['<profile>']
  const workers = result.ready.worker.length ? result.ready.worker : ['<profile>']
  lines.push('## 还要你手动跑的', '', '这些会读写真实仓库或调用 GitHub，脚本不替你跑。', '',
    '| 命令 | 作用 | 备注 |', '| --- | --- | --- |',
    ...analysts.map(id => `| \`uv run --project packages/agent contribbot --profile ${id} patrol <owner/repo>\` | 巡检分析 | P2：每个 analyst profile 一次 |`),
    ...workers.map(id => `| \`uv run --project packages/agent contribbot remediate <干净仓库路径> --profile ${id} --prompt "…" --validate "…"\` | 隔离修复 | P2：不提交、不推送 |`), '')
  return lines.join('\n')
}

async function main() {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const argv = process.argv.slice(2)
  const unknown = argv.filter(arg => !['--skip-checks', '--real-calls'].includes(arg))
  if (unknown.length) throw new Error(`Usage: pnpm verify:local [--skip-checks] [--real-calls]. Unknown: ${unknown.join(' ')}`)
  const result = runVerify({ repo, skipChecks: argv.includes('--skip-checks'), realCalls: argv.includes('--real-calls') })
  const now = new Date(result.at)
  const pad = value => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  const file = path.join(repo, 'docs', 'progress', `verify-${stamp}.md`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, renderReport(result))
  console.log(`${result.failed ? 'FAILED' : 'OK'}: report written to ${file}`)
  process.exitCode = result.failed ? 1 : 0
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
