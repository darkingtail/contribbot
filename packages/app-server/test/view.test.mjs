import { describe, expect, it } from 'vitest'
import {
  archivePanel, attentionTarget, proposalCard, esc, knowledgeView, newTodoForm, nextPanel, overview, parseRoute, projectCard, table, todoActions, todoDetail, todosView, upstreamView,
} from '../public/view.js'

// The data view's pure renderer: escaping, routes, Note columns, and nothing shown as a number
// when the API said the data could not be read.

const digest = 'a'.repeat(64)
const repository = { platform: 'github', instance: 'https://github.com', path: 'octo/alpha' }
const counts = { active: 2, idea: 1, backlog: 3, paused: 0, done: 1, cancelled: 0 }
const project = (extra = {}) => ({
  digest, repository, display: 'octo/alpha', mode: 'none', lifecycle: { status: 'active' },
  parent: { status: 'unknown' }, tracking: { status: 'pending' }, todos: { total: 7, by_status: counts },
  patrol: { run_id: 'run-1', status: 'completed', recorded_at: '2026-12-04T00:00:00Z' }, ...extra,
})

describe('view', () => {
  it('escapes every API value, including hostile titles and records', () => {
    expect(esc('<img src=x onerror=alert(1)>"\'&')).toBe('&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;')
    const html = todosView([{ project: project(), todos: [{ id: 't"1', title: '<script>x</script>', ref: null, status: 'active', branch: null, execution: null }] }], [])
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(html).toContain(`#/p/${digest}/todo/t%221`)
  })

  it('parses only known routes and falls back to the overview', () => {
    expect(parseRoute(`#/p/${digest}/todo/t%2F1`)).toEqual({ view: 'todo', digest, id: 't/1' })
    expect(parseRoute(`#/p/${digest}/upstream`)).toEqual({ view: 'project', digest, tab: 'upstream' })
    expect(parseRoute(`#/p/${digest}/knowledge/testing`)).toEqual({ view: 'knowledge', digest, name: 'testing' })
    expect(parseRoute('#/todos')).toEqual({ view: 'todos' })
    for (const hash of ['', '#/', '#/p/nothex', `#/p/${digest}/secrets`, '#/%E0%A4%A', `#/p/${digest}/todo/a/b`]) {
      expect(parseRoute(hash), hash).toEqual({ view: 'overview' })
    }
    expect(attentionTarget({ kind: 'todo', digest, todo_id: 't-1' })).toBe(`#/p/${digest}/todo/t-1`)
    expect(attentionTarget({ kind: 'upstream', digest })).toBe(`#/p/${digest}/upstream`)
  })

  it('ends every table with a Note column', () => {
    expect(table(['A'], [['1', 'note']], 'none')).toMatch(/<th>A<\/th><th>Note<\/th>/)
    expect(table(['A'], [], 'nothing here')).toContain('nothing here')
  })

  it('shows unknown, never zero, when Todo or patrol data could not be read', () => {
    const card = projectCard(project({ todos: null, patrol: null }))
    expect(card).toContain('unknown')
    expect(card).not.toMatch(/<strong>0<\/strong>/)
    const html = overview({
      status: 'active',
      projects: { data: [project({ todos: null })], problems: [{ code: 'todo_data_unreadable', digest, message: 'bad yaml' }] },
      attention: { data: { needs_you: [{ type: 'data_problem', digest, repository: 'octo/alpha', at: null, target: { kind: 'project', digest }, summary: 'bad yaml' }], waiting: [] }, problems: [] },
    })
    expect(html).toContain('Data diagnostics')
    expect(html).toContain('todo_data_unreadable')
    expect(html).toMatch(/Active todos<\/div><div class="metric-value"><span class="muted">unknown/)
    expect(todosView([{ project: project(), todos: null }], [])).toContain('incomplete data')
  })

  it('renders the next suggestion as a sourced suggestion, and says so when it is withheld', () => {
    const next = {
      action: 'recover_pending', reason: 'An unresolved pr request', needs_user: ['Decide <x>'],
      sources: [{ kind: 'remote_effect', id: 'abc', at: null }], workflow_revision: 4, workspace_observation: 'not_observed', recorded_next: 'old note',
    }
    const html = nextPanel(next)
    expect(html).toContain('recover pending')
    expect(html).toContain('Decide &lt;x&gt;')
    expect(html).toContain('remote effect')
    expect(html).toContain('history, not an instruction')
    expect(html).toContain('workspace was not observed')
    expect(html).toContain('workflow revision 4')
    expect(nextPanel(null)).toContain('Withheld')

    const todo = { id: 't-1', title: 'T', type: 'feature', status: 'done', executions: [] }
    const summary = { id: 't-1', ref: null, difficulty: null, lifecycle_revision: 2, branch: null, pr: 5, pull_requests: [], created: 'c', updated: 'u', execution: null }
    const detail = todoDetail(digest, { data: { todo, archived: false, summary, record: '# <b>Record</b>', next_suggestion: next }, problems: [] })
    expect(detail).toContain('not archived')
    expect(detail).toContain('&lt;b&gt;Record&lt;/b&gt;')
    expect(detail).toContain('#5')
  })

  it('shows upstream and knowledge as unavailable rather than empty when unreadable', () => {
    expect(upstreamView({ data: { tracking: { status: 'pending' }, sources: null }, problems: [{ code: 'upstream_data_unreadable', digest, message: 'x' }] }))
      .toContain('Upstream data unavailable')
    expect(knowledgeView(digest, { data: { entries: null, proposals: null }, problems: [] })).toContain('Knowledge entries unavailable')
  })

  it('write controls carry the seen revision and status, and offer only local actions', () => {
    const summary = { id: 't-"1', ref: 'r<1>', status: 'backlog', lifecycle_revision: 3 }
    const html = todoActions(summary, false)
    expect(html).toContain('data-id="t-&quot;1"')
    expect(html).toContain('data-revision="3"')
    expect(html).toContain('data-status="backlog"')
    expect(html).toContain('Move to idea')
    expect(html).toContain('Move to active')
    expect(html).not.toContain('Move to backlog')
    expect(html).toContain('id="todo-note"')
    expect(html).toContain('id="todo-cancel"')
    expect(html).toMatch(/run in the agent/)
    expect(todoActions({ ...summary, ref: null }, false)).not.toContain('id="todo-note"')
    const ended = todoActions({ ...summary, status: 'done' }, false)
    expect(ended).not.toContain('Move to')
    expect(ended).not.toContain('id="todo-cancel"')
    expect(ended).toContain('Reopen it through the agent')
    expect(todoActions({ ...summary, status: 'paused' }, false)).not.toContain('Move to')
    expect(todoActions(summary, true)).toContain('Archived; read-only here')
    expect(newTodoForm()).toMatch(/issue-backed Todo \(#123\) use the agent/)

    expect(archivePanel(null)).toContain('data-action="archive-preview"')
    const preview = archivePanel({
      rows: [
        { todo_id: 't-1', title: '<i>x</i>', status: 'done', snapshot: 'a'.repeat(64), note: 'Not archived; requires explicit selection.' },
        { todo_id: null, title: 'legacy', status: 'cancelled', snapshot: null, note: 'Legacy identity missing.' },
      ],
      eligible: [], results: [{ todo_id: 't-9', result: 'failed', note: 'Todo changed after preview', conflict: true }],
    })
    expect(preview.match(/class="archive-pick"/g)).toHaveLength(1)
    expect(preview).toContain(`data-snapshot="${'a'.repeat(64)}"`)
    expect(preview).toContain('&lt;i&gt;x&lt;/i&gt;')
    expect(preview).toContain('Todo changed after preview')
    expect(preview).toContain('<th>Note</th>')
  })

  it('B2 controls: skip per undecided commit, apply and reject per pending proposal, all escaped', () => {
    const upstream = upstreamView({ data: { tracking: { status: 'pending' }, sources: [{
      digest: 'b'.repeat(64), display: 'vendor/lib', versions: [],
      daily: { last_checked: null, total: 1, pending: [{ sha: 'c'.repeat(40), type: 'feat', date: 'd', message: '<b>x</b>' }] },
    }] }, problems: [] })
    expect(upstream).toContain(`data-sha="${'c'.repeat(40)}"`)
    expect(upstream).toContain(`data-source="${'b'.repeat(64)}"`)
    expect(upstream).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(upstream).toMatch(/runs in the agent/)
    const card = proposalCard({ id: 'kp-1', title: 'T', action: 'append', target: 'testing', source_type: 'manual', evidence_count: 2, created_at: null, rationale: '', proposed_content: '<script>bad()</script>' })
    expect(card).toContain('data-action="apply-proposal" data-id="kp-1"')
    expect(card).toContain('data-action="reject-proposal" data-id="kp-1"')
    expect(card).toContain('&lt;script&gt;bad()&lt;/script&gt;')
    expect(card).not.toContain('<script>')
    expect(knowledgeView(digest, { data: { entries: [], proposals: { counts: { pending: 0 }, pending: [] } }, problems: [] })).toContain('No pending proposals.')
  })
})

