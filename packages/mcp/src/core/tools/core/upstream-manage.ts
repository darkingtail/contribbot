import { UpstreamStore } from 'contribbot-core/upstream/store'
import { RecordFiles } from 'contribbot-core/todo/record-files'
import { UPSTREAM_ITEM_STATUSES, TODO_DIFFICULTIES, validateEnum } from '../../enums.js'
import type { UpstreamItemStatus, TodoDifficulty } from '../../enums.js'
import { resolveRepo } from '../../utils/resolve-repo.js'
import { difficultyLabel, markdownTable } from '../../utils/format.js'
import {
  repositoryDisplay,
  repositoryIdentityKey,
  repositoryRefSchema,
  repositoryWebUrl,
  type RepositoryInput,
  type RepositoryRef,
} from 'contribbot-core/repository/ref'

function statusIcon(s: string): string {
  if (s === 'done') return '✅'
  if (s === 'pr_submitted') return '🔵'
  return '⬜'
}

function supportsGitHubWebLinks(repository: RepositoryRef): boolean {
  return repository.platform === 'github' && repository.instance === 'https://github.com'
}

export async function upstreamList(repo?: RepositoryInput, upstreamRepo?: RepositoryRef): Promise<string> {
  const { directory: contribDir } = await resolveRepo(repo)
  const store = new UpstreamStore(contribDir)

  const allRepos = store.listRepos()
  const sourceFilter = upstreamRepo === undefined ? undefined : repositoryRefSchema.parse(upstreamRepo)

  if (allRepos.length === 0) {
    return `## Upstream\n\n_No upstream data yet. Use \`upstream_sync_check\` to import versions._`
  }

  const reposToShow = sourceFilter
    ? allRepos.filter(r => repositoryIdentityKey(r) === repositoryIdentityKey(sourceFilter))
    : allRepos

  if (reposToShow.length === 0) {
    return `## Upstream\n\n_No data for "${repositoryDisplay(sourceFilter!)}"._`
  }

  const sections: string[] = []

  for (const upRepo of reposToShow) {
    const label = repositoryDisplay(upRepo)
    const versions = store.listVersions(upRepo)
    const daily = store.getDaily(upRepo)

    const activeVersions = versions.filter(v => v.status === 'active')
    const doneVersions = versions.filter(v => v.status === 'done')

    const pendingCommits = daily.commits.filter(c => c.action === null)
    const processedCommits = daily.commits.filter(c => c.action !== null)

    const summaryParts: string[] = []
    summaryParts.push(`Versions: ${activeVersions.length} active · ${doneVersions.length} done`)
    if (daily.last_checked) {
      summaryParts.push(`Daily: 最后检查 ${daily.last_checked}`)
    }

    const lines: string[] = [
      `## Upstream — ${label}`,
      `> ${summaryParts.join(' | ')}`,
      '',
    ]

    // Version sync table
    if (versions.length > 0) {
      lines.push('### 版本同步')
      const rows = versions.map((ver) => {
        const doneItems = ver.items.filter(i => i.status === 'done').length
        const totalItems = ver.items.length
        const version = supportsGitHubWebLinks(upRepo)
          ? `[${ver.version}](${repositoryWebUrl(upRepo)}/releases/tag/${encodeURIComponent(ver.version)})`
          : ver.version
        return [
          version,
          ver.status,
          `${totalItems} item${totalItems !== 1 ? 's' : ''}`,
          `${doneItems}/${totalItems} done`,
          'Local tracking record',
        ]
      })
      lines.push(markdownTable(['Version', 'Status', 'Items', 'Progress', 'Remark'], rows))

      lines.push('')
    }

    // Daily commits summary
    if (daily.commits.length > 0) {
      lines.push('### 每日 Commits')
      lines.push(`> ${pendingCommits.length} 待处理 · ${processedCommits.length} 已处理 · 共 ${daily.commits.length} 条`)
      lines.push('')
    }

    sections.push(lines.join('\n'))
  }

  return sections.join('\n---\n\n')
}

export async function upstreamDetail(
  upstreamRepo: RepositoryRef,
  version: string,
  repo?: RepositoryInput,
): Promise<string> {
  const { directory: contribDir } = await resolveRepo(repo)
  const source = repositoryRefSchema.parse(upstreamRepo)
  const label = repositoryDisplay(source)

  // Try reading record file first
  const records = new RecordFiles(contribDir)
  const recordContent = records.readUpstreamRecord(source, version)
  if (recordContent) {
    return recordContent
  }

  // No record file — render from UpstreamStore
  const store = new UpstreamStore(contribDir)
  const versions = store.listVersions(source)
  const ver = versions.find(v => v.version === version)

  if (!ver) {
    throw new Error(`Version "${version}" not found for ${label}. Use upstream_list to see available versions.`)
  }

  const rows = ver.items.map((item, i) => {
    const prText = item.pr && supportsGitHubWebLinks(source)
      ? `[#${item.pr}](${repositoryWebUrl(source)}/pull/${item.pr})`
      : item.pr ? `#${item.pr}` : '—'
    return [
      `${i + 1}`,
      item.title,
      item.type,
      difficultyLabel(item.difficulty),
      `${statusIcon(item.status)} ${item.status}`,
      prText,
      'Local tracking record',
    ]
  })

  return [
    `# ${label}@${version}`,
    '',
    `> Status: ${ver.status} · ${ver.items.length} items`,
    '',
    markdownTable(['#', 'Title', 'Type', 'Difficulty', 'Status', 'PR', 'Remark'], rows),
  ].join('\n')
}

export async function upstreamUpdate(
  upstreamRepo: RepositoryRef,
  version: string,
  itemIndex: number,
  fields: { status?: string; pr?: number; difficulty?: string },
  repo?: RepositoryInput,
): Promise<string> {
  const { directory: contribDir } = await resolveRepo(repo)
  const source = repositoryRefSchema.parse(upstreamRepo)
  const label = repositoryDisplay(source)
  const store = new UpstreamStore(contribDir)

  // Validate version exists
  const versions = store.listVersions(source)
  const ver = versions.find(v => v.version === version)

  if (!ver) {
    throw new Error(`Version "${version}" not found for ${label}.`)
  }

  // Convert 1-based index to 0-based
  const idx = itemIndex - 1
  if (idx < 0 || idx >= ver.items.length) {
    throw new Error(`Item index ${itemIndex} out of range (1-${ver.items.length}).`)
  }

  const item = ver.items[idx]!
  const changes: string[] = []

  const updateFields: { status?: UpstreamItemStatus; pr?: number; difficulty?: TodoDifficulty | null } = {}

  if (fields.status) {
    updateFields.status = validateEnum(UPSTREAM_ITEM_STATUSES, fields.status, 'status')
    changes.push(`status → ${fields.status}`)
  }

  if (fields.pr !== undefined) {
    updateFields.pr = fields.pr
    changes.push(`PR → #${fields.pr}`)

    // Auto-set status to pr_submitted if not explicitly provided
    if (!fields.status) {
      updateFields.status = 'pr_submitted'
      changes.push(`status → pr_submitted`)
    }
  }

  if (fields.difficulty) {
    updateFields.difficulty = validateEnum(TODO_DIFFICULTIES, fields.difficulty, 'difficulty')
    changes.push(`difficulty → ${fields.difficulty}`)
  }

  if (changes.length === 0) {
    return `No changes specified for item #${itemIndex}: **${item.title}**`
  }

  store.updateVersionItem(source, version, idx, updateFields)

  return `Updated ${label}@${version} #${itemIndex} **${item.title}**: ${changes.join(', ')}`
}
