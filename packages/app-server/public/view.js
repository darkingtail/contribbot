// Pure rendering for the data view and its local write controls: API response data in, HTML strings out. No DOM, no fetch,
// so it runs under Node tests too. Every value from the API passes through `esc`; stored
// Markdown (records, reports, knowledge) is shown as text, never rendered as HTML.

export const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
const words = value => String(value ?? '').replaceAll('_', ' ')
export const badge = (value, tone = value) => `<span class="badge ${esc(String(tone).replace(/[^a-z_]/gi, ''))}">${esc(words(value))}</span>`
const time = value => value ? `<time datetime="${esc(value)}">${esc(String(value).replace('T', ' ').replace(/\.\d+Z$|Z$/, ''))}</time>` : '—'
const unknown = value => value === null || value === undefined ? '<span class="muted">unknown</span>' : esc(value)
export const repositoryLabel = repository => `${repository.platform} · ${repository.instance} · ${repository.path}`

export const routes = {
  overview: () => '#/',
  todos: () => '#/todos',
  patrol: () => '#/patrol',
  project: (digest, tab = '') => `#/p/${encodeURIComponent(digest)}${tab ? `/${tab}` : ''}`,
  todo: (digest, id) => `#/p/${encodeURIComponent(digest)}/todo/${encodeURIComponent(id)}`,
  knowledge: (digest, name) => `#/p/${encodeURIComponent(digest)}/knowledge/${encodeURIComponent(name)}`,
}

/** `#/p/<digest>/todo/<id>` → `{ view: 'todo', digest, id }`. Unknown hashes fall back to the overview. */
export function parseRoute(hash) {
  const parts = String(hash ?? '').replace(/^#\/?/, '').split('/').filter(Boolean)
  let decoded
  try { decoded = parts.map(decodeURIComponent) }
  catch { return { view: 'overview' } }
  const [first, digest, second, third] = decoded
  if (first === 'todos' && decoded.length === 1) return { view: 'todos' }
  if (first === 'patrol' && decoded.length === 1) return { view: 'patrol' }
  if (first === 'p' && digest && /^[a-f0-9]{64}$/.test(digest)) {
    if (second === undefined) return { view: 'project', digest, tab: 'summary' }
    if (['todos', 'upstream', 'patrol', 'knowledge'].includes(second) && third === undefined) return { view: 'project', digest, tab: second }
    if (second === 'todo' && third && decoded.length === 4) return { view: 'todo', digest, id: third }
    if (second === 'knowledge' && third && decoded.length === 4) return { view: 'knowledge', digest, name: third }
  }
  return { view: 'overview' }
}

export function diagnostics(problems) {
  if (!problems?.length) return ''
  return `<section class="diagnostics" role="status"><h2>Data diagnostics</h2>${problems.map(problem =>
    `<p><strong>${esc(problem.code)}</strong>${problem.digest ? ` · <a href="${routes.project(problem.digest)}">${esc(problem.digest.slice(0, 12))}</a>` : ''}<br>${esc(problem.message)}</p>`).join('')}</section>`
}

/** A table that always ends with a Note column (CLAUDE.md: every list or table carries a remark column). */
export function table(headers, rows, empty) {
  if (!rows.length) return `<div class="empty">${esc(empty)}</div>`
  return `<div class="table-wrap"><table><thead><tr>${[...headers, 'Note'].map(header => `<th>${esc(header)}</th>`).join('')}</tr></thead><tbody>${
    rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}

const metric = (label, value, note = '') => `<div class="metric"><div class="metric-label">${esc(label)}</div><div class="metric-value">${value}</div>${note ? `<div class="metric-note">${esc(note)}</div>` : ''}</div>`
const section = (title, body, aside = '') => `<div class="section-head"><h2>${esc(title)}</h2>${aside}</div>${body}`
const fact = (label, value) => `<div class="fact"><span>${esc(label)}</span><span>${value}</span></div>`

export function attentionTarget(target) {
  if (target.kind === 'todo') return routes.todo(target.digest, target.todo_id)
  if (target.kind === 'project') return routes.project(target.digest)
  return routes.project(target.digest, target.kind)
}

const parentLabel = parent => parent?.status === 'confirmed' ? repositoryLabel(parent.repository) : words(parent?.status)
const trackingLabel = tracking => tracking?.status === 'configured' ? tracking.sources.map(repositoryLabel).join('; ') : words(tracking?.status)
const todoCount = (project, status) => project.todos === null ? null : project.todos.by_status[status]

export function projectCard(project) {
  const patrol = project.patrol === null ? badge('unknown') : badge(project.patrol.status)
  return `<a class="project-card" href="${routes.project(project.digest)}">
    <div class="project-title"><h3>${esc(project.repository.path)}</h3>${badge(project.lifecycle.status)}${badge(project.mode, 'mode')}${patrol}</div>
    <p>${esc(project.repository.platform)} · ${esc(project.repository.instance)}<br>Parent: ${esc(parentLabel(project.parent))}; Tracking: ${esc(trackingLabel(project.tracking))}</p>
    <div class="card-stats"><div class="card-stat"><strong>${unknown(todoCount(project, 'active'))}</strong><span>active</span></div><div class="card-stat"><strong>${project.todos === null ? unknown(null) : esc(project.todos.by_status.backlog + project.todos.by_status.idea)}</strong><span>backlog &amp; ideas</span></div><div class="card-stat"><strong>${unknown(project.todos?.total ?? null)}</strong><span>total todos</span></div></div>
  </a>`
}

export function overview({ projects, attention, status }) {
  const activeTodos = projects.data.some(project => project.todos === null)
    ? unknown(null) : esc(projects.data.reduce((sum, project) => sum + project.todos.by_status.active, 0))
  const needs = attention.data.needs_you
  const waiting = attention.data.waiting
  const problems = [...projects.problems, ...attention.problems.filter(item => !projects.problems.some(other => other.message === item.message))]
  const filter = `<label class="filter">Project status <select id="project-status">${['active', 'archived', 'all'].map(value => `<option value="${value}"${status === value ? ' selected' : ''}>${value}</option>`).join('')}</select></label>`
  return `${diagnostics(problems)}
    <div class="summary-grid">${metric('Tracked projects', esc(projects.data.length), status === 'active' ? '' : `status: ${status}`)}${metric('Active todos', activeTodos)}${metric('Needs you', esc(needs.length), 'across active projects')}${metric('Waiting on others', esc(waiting.length))}</div>
    ${section('Needs you', table(['Repository', 'What', 'When'], needs.map(item => [
      esc(item.repository), `<a href="${attentionTarget(item.target)}">${esc(words(item.type))}</a>`, time(item.at), esc(item.summary),
    ]), 'Nothing needs you right now.'), `<span>${esc(needs.length)} items</span>`)}
    ${section('Waiting on others', table(['Repository', 'What', 'Waiting on', 'When'], waiting.map(item => [
      esc(item.repository), `<a href="${attentionTarget(item.target)}">${esc(words(item.type))}</a>`, esc(item.waiting_on), time(item.at), `${esc(item.summary)}<br><span class="muted">${esc(item.reason)}</span>`,
    ]), 'Nothing is waiting on someone else.'), `<span>${esc(waiting.length)} items</span>`)}
    ${section('Tracked repositories', `<div class="project-grid">${projects.data.map(projectCard).join('') || '<div class="empty">No tracked repositories found.</div>'}</div>`, `${filter}<span>${esc(projects.data.length)} repositories</span>`)}`
}

export function patrolView(projects) {
  return `${diagnostics(projects.problems)}${section('Latest patrol per repository', table(['Repository', 'Status', 'Run', 'Recorded'], projects.data.map(project => [
    `<a href="${routes.project(project.digest, 'patrol')}">${esc(project.display)}</a>`,
    project.patrol === null ? badge('unknown') : badge(project.patrol.status),
    project.patrol === null ? unknown(null) : esc(project.patrol.run_id ?? '—'),
    time(project.patrol?.recorded_at), project.patrol === null ? 'Patrol data unreadable; see diagnostics.' : project.patrol.run_id ? '' : 'No patrol run recorded.',
  ]), 'No tracked repositories found.'))}`
}

const todoStatus = (todo, archived = false) => `${badge(todo.status)}${['done', 'cancelled'].includes(todo.status) && !archived ? ' <span class="muted">not archived</span>' : ''}`
const executionNote = execution => !execution ? '' : execution.blocked_on ? `Blocked on: ${esc(execution.blocked_on)}` : execution.next ? `Recorded next: ${esc(execution.next)}` : ''

export function todoRows(todos, { digest, display } = {}) {
  return todos.map(todo => [
    ...(display ? [`<a href="${routes.project(todo.digest ?? digest)}">${esc(display)}</a>`] : []),
    todo.id ? `<a href="${routes.todo(todo.digest ?? digest, todo.id)}">${esc(todo.title)}</a>` : `${esc(todo.title)} <span class="muted">(no id)</span>`,
    esc(todo.ref ?? '—'), todoStatus(todo),
    todo.execution ? `${esc(words(todo.execution.phase))}${todo.execution.managed ? ' · managed' : ''}` : '—',
    esc(todo.branch ?? '—'), executionNote(todo.execution),
  ])
}

/** Todos across repositories: one entry per project, `todos` null when that project's data could not be read. */
export function todosView(entries, problems) {
  const rows = entries.flatMap(entry => entry.todos === null ? [] : todoRows(entry.todos, { digest: entry.project.digest, display: entry.project.display }))
  const incomplete = entries.some(entry => entry.todos === null)
  return `${diagnostics(problems)}${section('Todos across active repositories', table(['Repository', 'Todo', 'Ref', 'Status', 'Execution', 'Branch'], rows,
    incomplete ? 'Todo data unavailable.' : 'No todos found.'), `<span>${esc(rows.length)} items${incomplete ? ' · incomplete data' : ''}</span>`)}`
}

const TABS = [['summary', 'Summary'], ['todos', 'Todos'], ['upstream', 'Upstream'], ['patrol', 'Patrol'], ['knowledge', 'Knowledge']]

export function projectHeader(project, tab) {
  return `<a class="back" href="${routes.overview()}">← All projects</a>
    <div class="detail-head"><div><h2>${esc(project.repository.path)}</h2><div class="detail-meta">${esc(repositoryLabel(project.repository))} · ${esc(project.mode)} · ${esc(project.lifecycle.status)}${project.lifecycle.archived_at ? ` · archived ${esc(project.lifecycle.archived_at)}` : ''}</div></div>${project.patrol === null ? badge('unknown') : badge(project.patrol.status)}</div>
    <nav class="tabs" aria-label="Project sections">${TABS.map(([id, label]) => `<a href="${routes.project(project.digest, id === 'summary' ? '' : id)}"${tab === id ? ' aria-current="page" class="active"' : ''}>${esc(label)}</a>`).join('')}</nav>`
}

export function projectSummary(project) {
  const counts = project.todos
  return `<div class="detail-grid"><div class="panel"><h3>Repository context</h3><div class="facts">
      ${fact('Platform', esc(project.repository.platform))}${fact('Instance', esc(project.repository.instance))}${fact('Path', esc(project.repository.path))}
      ${fact('Mode', esc(project.mode))}${fact('Lifecycle', esc(project.lifecycle.status))}${fact('Parent', esc(parentLabel(project.parent)))}${fact('Tracking', esc(trackingLabel(project.tracking)))}
      ${fact('Digest', `<code>${esc(project.digest)}</code>`)}
    </div></div>
    <div class="panel"><h3>Todos by status</h3>${counts === null ? '<div class="empty">Todo data unavailable.</div>'
      : `<div class="facts">${Object.entries(counts.by_status).map(([status, count]) => fact(words(status), esc(count))).join('')}${fact('Total', esc(counts.total))}</div>`}
      <h3 class="spaced">Latest patrol</h3><div class="facts">${project.patrol === null ? fact('Status', unknown(null))
        : `${fact('Status', badge(project.patrol.status))}${fact('Run', esc(project.patrol.run_id ?? '—'))}${fact('Recorded', time(project.patrol.recorded_at))}`}</div></div></div>`
}

export function projectTodos(digest, todos, status, archive = null) {
  const filter = `<label class="filter">Status <select id="todo-status"><option value="">all</option>${['idea', 'backlog', 'active', 'paused', 'done', 'cancelled'].map(value => `<option value="${value}"${status === value ? ' selected' : ''}>${value}</option>`).join('')}</select></label>`
  if (todos.data === null) return `${diagnostics(todos.problems)}<div class="empty">Todo data unavailable.</div>`
  return `${diagnostics(todos.problems)}${newTodoForm()}${section('Todos', table(['Todo', 'Ref', 'Status', 'Execution', 'Branch'], todoRows(todos.data, { digest }), 'No todos.'), `${filter}<span>${esc(todos.data.length)} items</span>`)}
    ${archivePanel(archive)}`
}

const AGENT_ONLY = 'Claiming, issues, pull requests, comments and fork sync reach GitHub, so they run in the agent (MCP), not here.'
// One message line per write panel; the page writes into the line of the panel that acted.
const message = () => '<p class="action-message" role="status" aria-live="polite"></p>'

/** Local-only add (B1): no issue refs; those read GitHub and go through the agent. */
export function newTodoForm() {
  return `<form class="panel write" id="new-todo" autocomplete="off"><h3>New Todo</h3>
    <div class="write-row"><input id="new-todo-text" name="text" required maxlength="500" placeholder="What needs doing" aria-label="Todo text">
      <input id="new-todo-ref" name="ref" maxlength="100" placeholder="ref (optional slug)" aria-label="Ref">
      <button class="button primary" type="submit">Add</button></div>
    <p class="muted small">Starts as an idea. For an issue-backed Todo (#123) use the agent: it reads the issue from GitHub.</p>${message()}</form>`
}

/** Archive: preview first, then confirm the exact selected snapshots (same two steps as todo_archive). */
export function archivePanel(archive) {
  if (archive === null) {
    return `<div class="panel write" id="archive-panel"><h3>Archive ended Todos</h3>
      <p class="muted small">Preview lists done and cancelled Todos. Nothing is archived until you select entries and confirm.</p>
      <button class="button" type="button" data-action="archive-preview">Preview archive</button>${message()}</div>`
  }
  const rows = archive.rows.map(row => [
    row.snapshot ? `<input type="checkbox" class="archive-pick" value="${esc(row.todo_id)}" data-snapshot="${esc(row.snapshot)}" aria-label="Select ${esc(row.title)}">` : '—',
    esc(row.title), badge(row.status), row.todo_id ? `<code>${esc(row.todo_id)}</code>` : '<span class="muted">unassigned</span>', esc(row.note),
  ])
  const results = archive.results ? table(['Todo', 'Result'], archive.results.map(row => [`<code>${esc(row.todo_id)}</code>`, badge(row.result, row.result === 'success' ? 'succeeded' : 'failed'), esc(row.note)]), 'No results.') : ''
  return `<div class="panel write" id="archive-panel"><h3>Archive preview</h3>
    ${results}${table(['Select', 'Title', 'Status', 'Todo ID'], rows, 'No ended Todos.')}
    <div class="write-row"><button class="button primary" type="button" data-action="archive-confirm">Archive selected</button>
      <button class="button" type="button" data-action="archive-close">Close</button></div>
    <p class="muted small">Each selection carries the snapshot shown here; a Todo changed since this preview is refused, not archived.</p>${message()}</div>`
}

/** Local writes on one Todo. The panel carries the revision and status this page saw; a stale one gets 409. */
export function todoActions(summary, archived) {
  if (archived) return '<div class="panel write"><h3>Change</h3><p class="muted small">Archived; read-only here. Restore it through the agent.</p></div>'
  if (!summary.id) return '<div class="panel write"><h3>Change</h3><p class="muted small">This Todo has no stable id yet; change it through the agent.</p></div>'
  const ended = ['done', 'cancelled'].includes(summary.status)
  const statuses = ['idea', 'backlog', 'active'].filter(status => status !== summary.status)
  const canMove = ['idea', 'backlog', 'active'].includes(summary.status)
  return `<div class="panel write" id="todo-actions" data-id="${esc(summary.id)}" data-revision="${esc(summary.lifecycle_revision)}" data-status="${esc(summary.status)}"><h3>Change</h3>
    ${canMove ? `<div class="write-row">${statuses.map(status => `<button class="button" type="button" data-action="status" data-status="${status}">Move to ${status}</button>`).join('')}</div>`
      : `<p class="muted small">${ended ? 'Ended. Reopen it through the agent before changing its status.' : 'Paused or managed work changes through the agent’s control requests.'}</p>`}
    ${summary.ref ? `<form id="todo-note" autocomplete="off"><label class="small" for="note-text">Add a note to the record</label>
      <textarea id="note-text" required maxlength="10000" rows="3"></textarea>
      <div class="write-row"><button class="button" type="submit">Add note</button></div></form>` : ''}
    ${ended ? '' : `<form id="todo-cancel" autocomplete="off"><label class="small" for="cancel-decision">Cancel this Todo (no work started, or legacy execution)</label>
      <input id="cancel-decision" required maxlength="2000" placeholder="Why it is no longer needed">
      <div class="write-row"><button class="button danger" type="submit">Cancel Todo</button></div></form>`}
    ${message()}<p class="muted small">${AGENT_ONLY}</p></div>`
}

export function upstreamView(upstream) {
  const { tracking, sources } = upstream.data
  const head = `<div class="panel"><div class="facts">${fact('Tracking', esc(trackingLabel(tracking)))}</div></div>`
  if (sources === null) return `${diagnostics(upstream.problems)}${head}<div class="empty">Upstream data unavailable.</div>`
  return `${diagnostics(upstream.problems)}${head}${sources.map(source => `
    ${section(source.display, table(['Version', 'Status', 'Items'], source.versions.map(version => [
      esc(version.version), badge(version.status), esc(version.items.length),
      esc(version.items.filter(item => item.status !== 'done').map(item => `${item.title} (${words(item.status)}${item.pr ? `, PR #${item.pr}` : ''})`).join('; ')),
    ]), 'No versions recorded.'), `<span>${esc(source.versions.length)} versions</span>`)}
    ${section('Daily commits awaiting a decision', table(['Commit', 'Type', 'Date', 'Decide'], source.daily.pending.map(commit => [
      `<code>${esc(commit.sha.slice(0, 10))}</code>`, esc(commit.type), esc(commit.date),
      `<button class="button small-button" type="button" data-action="skip-commit" data-source="${esc(source.digest)}" data-sha="${esc(commit.sha)}">Skip</button>`,
      esc(commit.message),
    ]), 'No undecided daily commits.'), `<span>${esc(source.daily.pending.length)} of ${esc(source.daily.total)} · last checked ${source.daily.last_checked ? esc(source.daily.last_checked) : 'never'}</span>`)}`).join('') || '<div class="empty">No upstream sources recorded.</div>'}
    <div class="write" id="upstream-writes">${message()}<p class="muted small">Skip records that the commit needs nothing from you. Turning a commit into a Todo, issue or pull request reaches GitHub, so it runs in the agent (upstream_daily_act).</p></div>`
}

export function patrolReport(patrol) {
  const data = patrol.data
  if (data === null) return `${diagnostics(patrol.problems)}<div class="empty">Patrol report unavailable.</div>`
  return `${diagnostics(patrol.problems)}<div class="panel"><div class="facts">${fact('Status', badge(data.status))}${fact('Run', esc(data.run_id ?? '—'))}${fact('Recorded', time(data.recorded_at))}</div>
    <h3 class="spaced">Report</h3><pre class="report">${esc(data.report || (data.status === 'not_run' ? 'No patrol report yet.' : 'Empty report.'))}</pre></div>`
}

export function knowledgeView(digest, knowledge) {
  const { entries, proposals } = knowledge.data
  return `${diagnostics(knowledge.problems)}
    ${section('Entries', entries === null ? '<div class="empty">Knowledge entries unavailable.</div>' : table(['Entry'], entries.map(entry => [
      `<a href="${routes.knowledge(digest, entry.name)}">${esc(entry.name)}</a>`, esc(entry.description),
    ]), 'No knowledge entries.'))}
    ${section('Pending proposals', proposals === null ? '<div class="empty">Proposals unavailable.</div>' : `<div class="write" id="knowledge-writes">${proposals.pending.length ? proposals.pending.map(proposalCard).join('') : '<div class="empty">No pending proposals.</div>'}${message()}</div>`,
      proposals === null ? '' : `<span>${Object.entries(proposals.counts).map(([key, count]) => `${esc(words(key))} ${esc(count)}`).join(' · ')}</span>`)}
    <p class="muted small">Entries are edited only by applying a reviewed proposal. Apply writes the proposed content (with a provenance footer); reject leaves knowledge unchanged. Roll back an applied proposal through the agent.</p>`
}

/** One pending proposal: what it would write, and the two review buttons. */
export function proposalCard(item) {
  return `<div class="panel proposal">
    <div class="proposal-head"><strong>${esc(item.title)}</strong> ${badge(item.action, 'mode')} <code>${esc(item.id)}</code></div>
    <div class="facts">${fact('Target', esc(item.target))}${fact('Source', `${esc(item.source_type)} · ${esc(item.evidence_count)} evidence`)}${fact('Created', time(item.created_at))}</div>
    ${item.rationale ? `<p class="small">${esc(item.rationale)}</p>` : ''}
    <details><summary class="small">Proposed content</summary><pre class="report">${esc(item.proposed_content ?? '')}</pre></details>
    <div class="write-row"><button class="button primary" type="button" data-action="apply-proposal" data-id="${esc(item.id)}">Apply</button>
      <input class="reject-reason" id="reject-${esc(item.id)}" data-id="${esc(item.id)}" maxlength="2000" placeholder="Reason (optional)" aria-label="Reject reason for ${esc(item.id)}">
      <button class="button danger" type="button" data-action="reject-proposal" data-id="${esc(item.id)}">Reject</button></div></div>`
}

export function knowledgeEntry(digest, entry) {
  return `<a class="back" href="${routes.project(digest, 'knowledge')}">← Knowledge</a>${diagnostics(entry.problems)}
    <div class="panel"><h3>${esc(entry.data.name)}</h3><pre class="report">${esc(entry.data.content)}</pre></div>`
}

export function nextPanel(next) {
  if (next === null) return '<div class="panel next"><h3>Suggested next step</h3><p class="muted">Withheld: the data it depends on could not be read (see diagnostics).</p></div>'
  return `<div class="panel next"><h3>Suggested next step</h3>
    <div class="next-action">${badge(next.action, next.action === 'recover_pending' ? 'attention' : 'next')}</div>
    <p>${esc(next.reason)}</p>
    ${next.needs_user.length ? `<h4>Needs your decision</h4><ul>${next.needs_user.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
    ${table(['Source', 'Id', 'At'], next.sources.map(source => [esc(words(source.kind)), `<code>${esc(source.id)}</code>`, time(source.at), '']), 'No sources.')}
    ${next.recorded_next ? `<p class="muted small">Recorded next (history, not an instruction): ${esc(next.recorded_next)}</p>` : ''}
    <p class="muted small">Derived from stored records only; the workspace was not observed${next.workflow_revision === null ? '' : ` · workflow revision ${esc(next.workflow_revision)}`}. A suggestion, not an authorization.</p></div>`
}

export function todoDetail(digest, detail) {
  const { todo, archived, summary, record, next_suggestion: next } = detail.data
  const pulls = summary.pull_requests.map(pull => `${repositoryLabel(pull.repository)} #${pull.number}`)
  if (summary.pr !== null && !pulls.length) pulls.push(`#${summary.pr}`)
  const executions = todo.executions ?? []
  return `<a class="back" href="${routes.project(digest, 'todos')}">← Todos</a>${diagnostics(detail.problems)}
    <div class="detail-head"><div><h2>${esc(todo.title)}</h2><div class="detail-meta">${esc(todo.type)} · ${esc(summary.ref ?? 'no ref')}${archived ? ' · archived' : ''}</div></div>${todoStatus(todo, archived)}</div>
    <div class="detail-grid"><div>${nextPanel(next)}
      ${section('Executions', table(['Execution', 'Goal', 'Phase', 'Opened', 'Closed', 'Outcome'], executions.map(execution => [
        `<code>${esc(execution.id)}</code>`, esc(execution.goal), esc(words(execution.phase)), time(execution.opened_at), time(execution.closed_at), esc(execution.outcome ?? '—'),
        esc(execution.blocked_on ? `Blocked on: ${execution.blocked_on}` : execution.outcome_note || ''),
      ]), 'No executions.'))}
      ${section('Implementation record', record === null ? '<div class="empty">No implementation record.</div>' : `<div class="panel"><pre class="report">${esc(record)}</pre></div>`)}</div>
      <div><div class="panel"><h3>Todo</h3><div class="facts">
        ${fact('Id', `<code>${esc(summary.id ?? '—')}</code>`)}${fact('Status', esc(todo.status))}${fact('Difficulty', esc(summary.difficulty ?? '—'))}
        ${fact('Lifecycle revision', esc(summary.lifecycle_revision))}${fact('Branch', esc(summary.branch ?? '—'))}${fact('Pull requests', esc(pulls.join('; ') || '—'))}
        ${fact('Created', esc(summary.created))}${fact('Updated', esc(summary.updated))}
        ${summary.execution ? `${fact('Execution', `<code>${esc(summary.execution.id)}</code>`)}${fact('Phase', esc(words(summary.execution.phase)))}${fact('Managed', summary.execution.managed ? 'yes' : 'no (legacy)')}` : ''}
      </div></div>${todoActions(summary, archived)}</div></div>`
}

export const signedOut = () => `<div class="panel signin"><h3>Not signed in</h3>
  <p>Open the one-time login URL that <code>contribbot-app serve</code> printed. It signs this browser in with a session cookie and works once.</p>
  <p class="muted">Lost it? Restart the app server for a new one. Scripts can instead send the token from <code>server.json</code> as a Bearer header.</p></div>`
