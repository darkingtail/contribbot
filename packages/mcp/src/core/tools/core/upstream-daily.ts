import { parseRepo, getCompareCommits, listReleases, listTags, searchIssues } from '../../clients/github.js'
import { UpstreamStore } from 'contribbot-core/upstream/store'
import { DAILY_COMMIT_ACTIONS, validateEnum } from '../../enums.js'
import type { DailyCommitAction } from '../../enums.js'
import { markdownTable } from '../../utils/format.js'
import { resolveRepo, resolveRepoIdentity } from '../../utils/resolve-repo.js'
import { repositoryDisplay, repositoryRefSchema, type RepositoryInput, type RepositoryRef } from 'contribbot-core/repository/ref'

const COMMIT_TYPES = new Set(['feat', 'fix', 'refactor', 'docs', 'style', 'perf', 'test', 'build', 'ci', 'chore', 'revert'])

// Leading ticket numbers such as "[SECU-748] " or "[WEB-1][#42] ". Other brackets ("[Button] ...") carry meaning and stay.
const TICKET_PREFIX = /^\s*(?:\[(?:[A-Za-z][A-Za-z0-9_]*-\d+|#\d+)\]\s*)+/

interface CommitTitle {
  /** Known conventional type, or null. */
  type: string | null
  scope: string | null
  /** Title without ticket numbers, type and scope. */
  subject: string
}

function parseCommitTitle(message: string): CommitTitle {
  const title = (message.split('\n')[0] ?? '').replace(TICKET_PREFIX, '')
  const word = title.match(/^(\w+)(?=[\s(:!])/)?.[1]?.toLowerCase()
  const type = word && COMMIT_TYPES.has(word) ? word : null
  const scope = title.match(/^\w+\(([^)]+)\)/)?.[1] ?? null
  // "type(scope)!: subject", or a known type without a colon ("Fix voting ...")
  const header = title.match(/^\w+(?:\([^)]*\))?!?\s*:\s*/)?.[0] ?? (type ? title.match(/^\w+\s+/)?.[0] : undefined) ?? ''
  return { type, scope, subject: title.slice(header.length).trim() }
}

function parseCommitType(message: string): string {
  return parseCommitTitle(message).type ?? 'chore'
}

function extractSearchKeywords(message: string): string | null {
  const { scope, subject } = parseCommitTitle(message)
  const words = subject
    .split(/[\s:,]+/)
    .filter(w => w.length > 2)
    .slice(0, 3)
  if (words.length === 0) return null

  // A scope alone ("security") matches unrelated issues, so it only narrows the subject words.
  const scopeWords = scope?.split(/[\s:,]+/).filter(Boolean) ?? []
  return [...new Set([...scopeWords, ...words])].join(' ')
}

// ── Noise Detection ──────────────────────────────────────

// Universal noise — applies to any upstream repo
const NOISE_TYPES = new Set(['ci', 'build', 'style'])

const NOISE_SCOPE_PATTERNS = [
  /^deps?$/i,
]

const NOISE_MESSAGE_PATTERNS = [
  /\bbump\b/i,
  /\bupgrade\s+dep/i,
  /\bdeps?\b.*\bupdate/i,
  /\bupdate\s+dependency\b/i,
]

/**
 * Suggest whether a commit should be skipped (noise) or is relevant.
 * Only flags universally irrelevant commits (CI, deps, build).
 * Project-specific filtering (React, site, dumi, etc.) should be handled
 * by the LLM using project skills as context.
 * Returns 'skip' for noise, null for relevant commits.
 */
export function suggestAction(type: string, message: string): 'skip' | null {
  // Type-based noise
  if (NOISE_TYPES.has(type)) return 'skip'

  // Scope-based noise (works for any type: chore(deps), fix(deps), etc.)
  const { scope } = parseCommitTitle(message)
  if (scope && NOISE_SCOPE_PATTERNS.some(p => p.test(scope))) return 'skip'

  // Message pattern matching
  const firstLine = message.split('\n')[0] ?? ''
  if (NOISE_MESSAGE_PATTERNS.some(p => p.test(firstLine))) return 'skip'

  return null
}

// ── Output Helpers ──────────────────────────────────────

function actionLabel(action: string | null): string {
  if (!action) return '—'
  if (action === 'synced') return '✓ synced'
  return action
}

function formatDate(isoDate: string): string {
  const d = new Date(isoDate)
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${month}-${day}`
}

// ── Main Functions ──────────────────────────────────────

async function resolveGithubDailyRepo(repo?: RepositoryInput) {
  const { repository } = await resolveRepoIdentity(repo)
  if (repository.platform !== 'github' || repository.instance !== 'https://github.com') {
    throw new Error('upstream_daily currently supports only repositories on GitHub.com.')
  }
  return resolveRepo(repository)
}

export async function upstreamDaily(
  upstreamRepo: RepositoryRef,
  repo?: RepositoryInput,
  sinceTag?: string,
): Promise<string> {
  const source = repositoryRefSchema.parse(upstreamRepo)
  const { owner: upOwner, name: upName } = parseRepo(source)
  const { owner: tgtOwner, name: tgtName, directory: contribDir, repository } = await resolveGithubDailyRepo(repo)
  const store = new UpstreamStore(contribDir)


  const upstreamRepoKey = source
  const identityArgs = `repo=${JSON.stringify(repository)}, upstream_repo=${JSON.stringify(source)}`
  let anchorTag = store.getLatestVersionTag(upstreamRepoKey)

  // ── State 1: No anchor, no sinceTag — show releases/tags for selection ──
  if (!anchorTag && !sinceTag) {
    const releases = await listReleases(upOwner, upName)

    // Fallback to tags if no releases found
    if (releases.length === 0) {
      const tags = await listTags(upOwner, upName)
      if (tags.length === 0) {
        return [
          `## Initialize Sync Anchor`,
          '',
          `No releases or tags found for ${upOwner}/${upName}.`,
          '',
          'You can use a specific commit SHA as the tracking anchor:',
          `\`upstream_daily(${identityArgs}, since_tag="<commit-sha>")\``,
          '',
          'The anchor marks the starting point — only commits after it will be tracked.',
        ].join('\n')
      }

      const lines: string[] = [
        `## Initialize Sync Anchor`,
        '',
        `No releases for ${upOwner}/${upName}. Showing tags instead:`,
        '',
        '| # | Tag | 备注 |',
        '|---|-----|------|',
      ]

      tags.forEach((tag, i) => {
        lines.push(`| ${i + 1} | ${tag.name} | ${repositoryDisplay(source)} |`)
      })

      lines.push('')
      lines.push('Select your current aligned version:')
      lines.push(`\`upstream_daily(${identityArgs}, since_tag=${JSON.stringify(tags[0]?.name ?? '')})\``)

      return lines.join('\n')
    }

    const lines: string[] = [
      `## Initialize Sync Anchor`,
      '',
      `No tracked versions for ${upOwner}/${upName}.`,
      '',
      '| # | Version | Date | 备注 |',
      '|---|---------|------|------|',
    ]

    releases.forEach((release, i) => {
      const date = release.published_at ? release.published_at.slice(0, 10) : '—'
      lines.push(`| ${i + 1} | ${release.tag_name} | ${date} | ${repositoryDisplay(source)} |`)
    })

    lines.push('')
    lines.push('Select your current aligned version:')
    lines.push(`\`upstream_daily(${identityArgs}, since_tag=${JSON.stringify(releases[0]?.tag_name ?? '')})\``)

    return lines.join('\n')
  }

  // ── State 2: No anchor, with sinceTag — initialize from releases or raw tag ──
  if (!anchorTag && sinceTag) {
    const releases = await listReleases(upOwner, upName, 100)

    // Match user input: exact first, then normalize (v prefix tolerance)
    const sinceIndex = releases.findIndex(r =>
      r.tag_name === sinceTag || r.tag_name.replace(/^v/, '') === sinceTag.replace(/^v/, ''),
    )

    if (sinceIndex !== -1) {
      // Found in releases — record newer releases as versions (store original tag_name)
      const newerReleases = releases.slice(0, sinceIndex)
      for (const release of [...newerReleases].reverse()) {
        store.addVersion(upstreamRepoKey, release.tag_name, [])
      }
      if (newerReleases.length === 0) {
        store.addVersion(upstreamRepoKey, releases[sinceIndex]!.tag_name, [])
      }
    }
    else {
      // Not found in releases — treat sinceTag as a raw tag/commit anchor (store as-is)
      store.addVersion(upstreamRepoKey, sinceTag, [])
    }

    anchorTag = store.getLatestVersionTag(upstreamRepoKey)
  }

  // ── State 3: Has anchor — normal run ──
  if (!anchorTag) {
    throw new Error(`Failed to establish anchor tag for ${upOwner}/${upName}`)
  }

  // Check for new releases and record them
  const releases = await listReleases(upOwner, upName)
  const anchorIndex = releases.findIndex(r =>
    r.tag_name === anchorTag || r.tag_name.replace(/^v/, '') === anchorTag!.replace(/^v/, ''),
  )

  if (anchorIndex > 0) {
    // There are newer releases — record them (oldest first, store original tag_name)
    const newerReleases = releases.slice(0, anchorIndex)
    for (const release of [...newerReleases].reverse()) {
      store.addVersion(upstreamRepoKey, release.tag_name, [])
    }
    anchorTag = store.getLatestVersionTag(upstreamRepoKey) ?? anchorTag
  }

  // Use stored anchorTag directly for compare (it's the original tag_name)
  const compareBase = anchorTag

  // Compare anchor..HEAD
  const compareResult = await getCompareCommits(upOwner, upName, compareBase, 'HEAD')

  // Deduplicate against existing daily commits
  const existingDaily = store.getDaily(upstreamRepoKey)
  const existingShas = new Set(existingDaily.commits.map(c => c.sha))
  const newCommits = compareResult.commits.filter(c => !existingShas.has(c.sha))

  interface NewCommitEntry {
    sha: string
    message: string
    type: string
    date: string
    action: DailyCommitAction | null
    ref: string | null
  }

  const newEntries: NewCommitEntry[] = []

  for (const commit of newCommits) {
    const firstLine = commit.commit.message.split('\n')[0] ?? ''
    const type = parseCommitType(commit.commit.message)
    const date = commit.commit.author?.date ?? new Date().toISOString()

    let action: DailyCommitAction | null = null
    let ref: string | null = null

    const keyword = extractSearchKeywords(commit.commit.message)
    if (keyword) {
      try {
        const results = await searchIssues(`${keyword} repo:${tgtOwner}/${tgtName}`, 3)
        const match = results[0]
        if (match) {
          action = match.pull_request ? 'pr' : 'issue'
          ref = `#${match.number}`
        }
      }
      catch {
        // Ignore search failures
      }
    }

    newEntries.push({
      sha: commit.sha,
      message: firstLine,
      type,
      date: date.slice(0, 10),
      action,
      ref,
    })
  }

  if (newEntries.length > 0) {
    store.addDailyCommits(
      upstreamRepoKey,
      newEntries.map(e => ({
        sha: e.sha,
        message: e.message,
        type: e.type,
        date: e.date,
      })),
    )

    // Batch update commits that have auto-detected actions
    const batchUpdates = newEntries
      .filter(e => e.action)
      .map(e => ({ sha: e.sha, fields: { action: e.action!, ref: e.ref } }))
    if (batchUpdates.length > 0) {
      store.updateDailyCommitBatch(upstreamRepoKey, batchUpdates)
    }
  }

  // Render output
  const allDaily = store.getDaily(upstreamRepoKey)
  const allCommits = allDaily.commits

  // Count categories
  const pending = allCommits.filter(c => c.action === null)
  const pendingRelevant = pending.filter(c => suggestAction(c.type, c.message) === null)
  const pendingNoise = pending.filter(c => suggestAction(c.type, c.message) === 'skip')
  const linkedCount = allCommits.filter(c => c.action !== null && c.action !== 'skip' && c.action !== 'synced').length
  const skippedCount = allCommits.filter(c => c.action === 'skip').length
  const syncedCount = allCommits.filter(c => c.action === 'synced').length

  const lines: string[] = [
    `## Daily — ${repositoryDisplay(source)}`,
    `> Anchor: ${anchorTag} · 最后检查: ${allDaily.last_checked ?? '—'} · ${newEntries.length} new · ${linkedCount} 已关联 · ${pendingRelevant.length} 待处理${pendingNoise.length > 0 ? ` · ${pendingNoise.length} 建议skip` : ''}${skippedCount > 0 ? ` · ${skippedCount} skipped` : ''}${syncedCount > 0 ? ` · ${syncedCount} synced` : ''}`,
    '',
  ]

  // Only show pending commits by default (actionable view)
  const sorted = [...allCommits]
    .filter(c => c.action === null)
    .sort((a, b) => b.date.localeCompare(a.date))

  if (sorted.length === 0) {
    lines.push('_All commits processed. No pending items._')
  }
  else {
    lines.push(markdownTable(
      ['#', 'SHA', 'Date', 'Type', 'Commit', 'Suggest', 'Action', 'Ref', '备注'],
      sorted.map((commit, i) => {
        const refText = commit.ref
          ? `[${commit.ref}](https://github.com/${tgtOwner}/${tgtName}/issues/${commit.ref.replace('#', '')})`
          : '—'
        const suggest = suggestAction(commit.type, commit.message) ?? '—'
        return [
          String(i + 1), commit.sha.slice(0, 7), formatDate(commit.date), commit.type,
          commit.message, suggest, actionLabel(commit.action), refText, repositoryDisplay(source),
        ]
      }),
    ))
  }

  return lines.join('\n')
}

export async function upstreamDailyAct(
  upstreamRepo: RepositoryRef,
  sha: string,
  action: string,
  ref?: string,
  repo?: RepositoryInput,
): Promise<string> {
  const source = repositoryRefSchema.parse(upstreamRepo)
  const label = repositoryDisplay(source)
  const { directory: contribDir } = await resolveGithubDailyRepo(repo)
  const store = new UpstreamStore(contribDir)

  const daily = store.getDaily(source)
  // Support matching by SHA prefix or PR number (e.g. "#57223" or "57223")
  const prMatch = sha.match(/^#?(\d{4,})$/)
  const commit = prMatch
    ? daily.commits.find(c => c.message.includes(`(#${prMatch[1]})`))
    : daily.commits.find(c => c.sha === sha || c.sha.startsWith(sha))

  if (!commit) {
    throw new Error(`Commit "${sha}" not found in daily data for ${label}. Use SHA prefix or PR number (e.g. "#57223").`)
  }

  store.updateDailyCommit(source, commit.sha, {
    action: validateEnum(DAILY_COMMIT_ACTIONS, action, 'action'),
    ref: ref ?? null,
  })

  return `Updated ${label} commit ${commit.sha.slice(0, 7)}: action → ${action}${ref ? `, ref → ${ref}` : ''}`
}

/**
 * Batch skip all commits that are suggested as noise.
 */
export async function upstreamDailySkipNoise(
  upstreamRepo: RepositoryRef,
  repo?: RepositoryInput,
): Promise<string> {
  const source = repositoryRefSchema.parse(upstreamRepo)
  const label = repositoryDisplay(source)
  const { directory: contribDir } = await resolveGithubDailyRepo(repo)
  const store = new UpstreamStore(contribDir)


  const daily = store.getDaily(source)

  const updates = daily.commits
    .filter(c => c.action === null && suggestAction(c.type, c.message) === 'skip')
    .map(c => ({ sha: c.sha, fields: { action: 'skip' as const } }))

  if (updates.length === 0) {
    return `No noise commits to skip for ${label}.`
  }

  store.updateDailyCommitBatch(source, updates)

  return `Skipped **${updates.length}** noise commits for ${label}. Use \`upstream_daily\` to see remaining.`
}
