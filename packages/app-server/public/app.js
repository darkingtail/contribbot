import {
  esc, knowledgeEntry, knowledgeView, overview, parseRoute, patrolReport, patrolView, projectHeader, projectSummary,
  projectTodos, signedOut, todoDetail, todosView, upstreamView,
} from './view.js'

// Data view (local app API design §3, exit item 7): talks only to /api/v1 of this server, with the
// session cookie the one-time login URL set. Live refresh follows project_changed. Writes (B1/B2,
// §4.3) are local only: Todo changes, skipping upstream commits, reviewing knowledge proposals.
// Each carries the revision and status this page showed, so a change
// made meanwhile by the agent is refused (409) and the page re-reads instead of overwriting it.

const app = document.querySelector('#app')
const title = document.querySelector('#page-title')
const eyebrow = document.querySelector('#page-eyebrow')
const updated = document.querySelector('#last-updated')
const liveDot = document.querySelector('#live-dot')
const liveText = document.querySelector('#live-text')
const state = { projectStatus: 'active', todoStatus: '', events: null, renderToken: 0, pendingRefresh: null, archive: null, flash: null, scope: null }

class SignedOut extends Error {}

async function api(path) {
  const response = await fetch(`/api/v1${path}`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
  if (response.status === 401) throw new SignedOut('Not signed in.')
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.error?.message ?? `Request failed with HTTP ${response.status}.`)
  return body
}

class Conflict extends Error {}

async function post(path, body) {
  const response = await fetch(`/api/v1${path}`, {
    method: 'POST', credentials: 'same-origin',
    headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (response.status === 401) throw new SignedOut('Not signed in.')
  const reply = await response.json().catch(() => null)
  const message = reply?.error?.message ?? `Request failed with HTTP ${response.status}.`
  if (response.status === 409) throw new Conflict(message)
  if (!response.ok) throw new Error(message)
  return reply
}

const projectPath = digest => `/projects/${encodeURIComponent(digest)}`

async function renderRoute(route) {
  if (route.view === 'todos') {
    const projects = await api('/projects?status=active')
    const entries = await Promise.all(projects.data.map(async project => {
      if (project.todos === null) return { project, todos: null, problems: [] }
      const todos = await api(`${projectPath(project.digest)}/todos`)
      return { project, todos: todos.data, problems: todos.problems }
    }))
    const problems = [...projects.problems, ...entries.flatMap(entry => entry.problems)]
    return { title: 'Todos', eyebrow: 'ALL ACTIVE REPOSITORIES', html: todosView(entries, problems) }
  }
  if (route.view === 'patrol') {
    return { title: 'Patrol', eyebrow: 'LATEST RUNS', html: patrolView(await api(`/projects?status=${state.projectStatus}`)) }
  }
  if (route.view === 'overview') {
    const [projects, attention] = await Promise.all([api(`/projects?status=${state.projectStatus}`), api('/attention')])
    return { title: 'Overview', eyebrow: 'ATTENTION AND PROJECTS', html: overview({ projects, attention, status: state.projectStatus }) }
  }
  const project = await api(projectPath(route.digest))
  const header = (tab) => projectHeader(project.data, tab)
  const base = { title: project.data.display, eyebrow: 'PROJECT' }
  if (route.view === 'todo') {
    const detail = await api(`${projectPath(route.digest)}/todos/${encodeURIComponent(route.id)}`)
    return { ...base, eyebrow: 'TODO', html: `${header('todos')}${todoDetail(route.digest, detail)}` }
  }
  if (route.view === 'knowledge') {
    const entry = await api(`${projectPath(route.digest)}/knowledge/${encodeURIComponent(route.name)}`)
    return { ...base, eyebrow: 'KNOWLEDGE', html: `${header('knowledge')}${knowledgeEntry(route.digest, entry)}` }
  }
  const tabs = {
    summary: async () => projectSummary(project.data),
    todos: async () => projectTodos(route.digest, await api(`${projectPath(route.digest)}/todos${state.todoStatus ? `?status=${state.todoStatus}` : ''}`), state.todoStatus,
      state.archive?.digest === route.digest ? state.archive.data : null),
    upstream: async () => upstreamView(await api(`${projectPath(route.digest)}/upstream`)),
    patrol: async () => patrolReport(await api(`${projectPath(route.digest)}/patrol/latest`)),
    knowledge: async () => knowledgeView(route.digest, await api(`${projectPath(route.digest)}/knowledge`)),
  }
  const problems = project.problems.length ? `<p class="muted small">This project has ${esc(project.problems.length)} data problem(s); the Overview lists them.</p>` : ''
  return { ...base, html: `${header(route.tab)}${problems}${await tabs[route.tab]()}` }
}

async function render({ quiet = false } = {}) {
  const token = ++state.renderToken
  const route = parseRoute(location.hash)
  document.querySelectorAll('[data-nav]').forEach(link => {
    const current = link.dataset.nav === route.view
    link.classList.toggle('active', current)
    if (current) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  })
  if (!quiet) app.innerHTML = '<div class="loading">Loading…</div>'
  try {
    const view = await renderRoute(route)
    if (token !== state.renderToken) return
    title.textContent = view.title
    eyebrow.textContent = view.eyebrow
    document.title = `${view.title} · contribbot`
    app.innerHTML = view.html
    updated.textContent = `Updated ${new Date().toLocaleTimeString()}`
    bindControls(route)
    showFlash()
    connectEvents()
    if (state.events?.readyState === EventSource.OPEN) setLive('on', 'Live: watching local data')
  }
  catch (error) {
    if (token !== state.renderToken) return
    if (error instanceof SignedOut) {
      title.textContent = 'Sign in'
      eyebrow.textContent = 'CONTRIBBOT'
      app.innerHTML = signedOut()
      setLive('off', 'Not signed in')
      return
    }
    app.innerHTML = `<div class="panel error"><h3>Could not load this view</h3><p>${esc(error.message)}</p></div>`
  }
}

/** `scope` is the id of the write panel (new-todo, todo-actions, archive-panel) whose line shows the text. */
function say(text, tone, scope) {
  const target = document.querySelector(`#${scope} .action-message`)
  if (!target) return
  target.textContent = text
  target.className = `action-message ${tone}`
}

/** A message that survives the re-renders after a write (its own and the live refresh it causes). */
function flash(text, tone) {
  state.flash = { text, tone, scope: state.scope, until: Date.now() + 6000 }
}

function showFlash() {
  if (!state.flash) return
  if (Date.now() > state.flash.until) state.flash = null
  else say(state.flash.text, state.flash.tone, state.flash.scope)
}

/** Text typed into the page's fields, so a re-read does not throw it away. */
function drafts() {
  return [...document.querySelectorAll('#app input[id], #app textarea[id]')]
    .filter(field => field.type !== 'checkbox' && field.value.trim() !== '')
    .map(field => ({ id: field.id, value: field.value, form: field.form?.id ?? null }))
}

function restore(saved) {
  for (const draft of saved) {
    const field = document.getElementById(draft.id)
    if (field && !field.value) field.value = draft.value
  }
}

/**
 * Runs one write; on success re-reads the view, on a stale view re-reads and says why. Drafts in
 * other fields are kept; the submitted form's text is kept only if the write did not happen.
 */
async function act(button, run, done, scope = button?.closest('.write')?.id ?? null) {
  const saved = drafts()
  const submitted = button?.form?.id ?? null
  state.scope = scope
  const controls = document.querySelectorAll('#app button, #app input, #app textarea')
  controls.forEach(control => { control.disabled = true })
  try {
    state.flash = null
    await run()
    if (!state.flash) flash(done, 'ok')
    await render({ quiet: true })
    restore(saved.filter(draft => submitted === null || draft.form !== submitted))
  }
  catch (error) {
    if (error instanceof SignedOut) return render()
    if (error instanceof Conflict) {
      flash(`${error.message} The page was re-read and nothing was saved; check it and try again.`, 'error')
      await render({ quiet: true })
      return restore(saved)
    }
    controls.forEach(control => { control.disabled = false })
    say(error.message, 'error', state.scope)
    button?.focus()
  }
}

function bindWrites(route) {
  if (!route.digest) return
  const base = `${projectPath(route.digest)}/todos`
  document.querySelector('#new-todo')?.addEventListener('submit', (event) => {
    event.preventDefault()
    const text = document.querySelector('#new-todo-text').value.trim()
    const ref = document.querySelector('#new-todo-ref').value.trim()
    // One request id per submission: a retried request cannot add the Todo twice.
    const body = { text, request_id: `app-${crypto.randomUUID()}`, ...(ref ? { ref } : {}) }
    act(event.submitter, async () => {
      const reply = await post(base, body)
      if (reply.data.outcome === 'exists') throw new Error(`A Todo with ref ${reply.data.todo.ref} already exists: ${reply.data.todo.title}.`)
    }, `Added “${text}”.`)
  })
  const actions = document.querySelector('#todo-actions')
  if (actions) {
    const { id, revision, status } = actions.dataset
    const path = `${base}/${encodeURIComponent(id)}`
    const expected = Number(revision)
    actions.querySelectorAll('[data-action="status"]').forEach(button => button.addEventListener('click', () => {
      act(button, () => post(`${path}/status`, { status: button.dataset.status, expected_status: status, expected_lifecycle_revision: expected }), `Moved to ${button.dataset.status}.`)
    }))
    document.querySelector('#todo-note')?.addEventListener('submit', (event) => {
      event.preventDefault()
      const note = document.querySelector('#note-text').value.trim()
      act(event.submitter, async () => {
        const reply = await post(`${path}/notes`, { note, expected_lifecycle_revision: expected })
        if (reply.data.result === 'already_recorded') flash('That note was already in the record.', 'ok')
      }, 'Note added to the record.')
    })
    document.querySelector('#todo-cancel')?.addEventListener('submit', (event) => {
      event.preventDefault()
      const decision = document.querySelector('#cancel-decision').value.trim()
      if (!window.confirm('Cancel this Todo? It stays visible until you archive it.')) return
      act(event.submitter, () => post(`${path}/cancel`, { decision, expected_lifecycle_revision: expected }), 'Cancelled. It is not archived.')
    })
  }
  document.querySelectorAll('[data-action="skip-commit"]').forEach(button => button.addEventListener('click', () => {
    // Expected undecided: the button exists only for commits the page showed as pending.
    act(button, () => post(`${projectPath(route.digest)}/upstream/daily/${encodeURIComponent(button.dataset.sha)}/skip`,
      { source: button.dataset.source, expected_action: null }), `Skipped ${button.dataset.sha.slice(0, 7)}.`, 'upstream-writes')
  }))
  document.querySelectorAll('[data-action="apply-proposal"]').forEach(button => button.addEventListener('click', () => {
    if (!window.confirm(`Apply ${button.dataset.id}? It writes the proposed content into the knowledge entry.`)) return
    act(button, () => post(`${projectPath(route.digest)}/knowledge/proposals/${encodeURIComponent(button.dataset.id)}/apply`, {}), `Applied ${button.dataset.id}.`)
  }))
  document.querySelectorAll('[data-action="reject-proposal"]').forEach(button => button.addEventListener('click', () => {
    const reason = document.querySelector(`.reject-reason[data-id="${CSS.escape(button.dataset.id)}"]`)?.value.trim()
    act(button, () => post(`${projectPath(route.digest)}/knowledge/proposals/${encodeURIComponent(button.dataset.id)}/reject`, reason ? { reason } : {}), `Rejected ${button.dataset.id}.`)
  }))
  const archive = document.querySelector('#archive-panel')
  archive?.querySelector('[data-action="archive-preview"]')?.addEventListener('click', (event) => {
    act(event.currentTarget, async () => {
      state.archive = { digest: route.digest, data: (await post(`${base}/archive/preview`, {})).data }
    }, 'Preview only; nothing was archived.')
  })
  archive?.querySelector('[data-action="archive-close"]')?.addEventListener('click', () => {
    state.archive = null
    render({ quiet: true })
  })
  archive?.querySelector('[data-action="archive-confirm"]')?.addEventListener('click', (event) => {
    const selections = [...archive.querySelectorAll('.archive-pick:checked')].map(box => ({ todo_id: box.value, snapshot: box.dataset.snapshot }))
    if (!selections.length) return say('Select at least one Todo to archive.', 'error', 'archive-panel')
    act(event.currentTarget, async () => {
      const results = (await post(`${base}/archive`, { selections })).data.results
      const preview = (await post(`${base}/archive/preview`, {})).data
      state.archive = { digest: route.digest, data: { ...preview, results } }
      const failed = results.filter(row => row.result !== 'success').length
      if (failed) flash(`${results.length - failed} archived, ${failed} refused; see the results.`, 'error')
    }, `${selections.length} archived.`)
  })
}

function bindControls(route) {
  bindWrites(route)
  document.querySelector('#project-status')?.addEventListener('change', event => {
    state.projectStatus = event.target.value
    render()
  })
  document.querySelector('#todo-status')?.addEventListener('change', event => {
    state.todoStatus = event.target.value
    render()
  })
}

function hasDraft() {
  return [...document.querySelectorAll('#app input, #app textarea')]
    .some(field => field.type === 'checkbox' ? field.checked : field.value.trim() !== '')
}

function setLive(mode, text) {
  liveDot.dataset.mode = mode
  liveText.textContent = text
}

/** Changes on disk arrive as project_changed; re-read the current view quietly, at most every 400 ms. */
function connectEvents() {
  if (state.events) return
  const events = new EventSource('/api/v1/events')
  state.events = events
  events.addEventListener('open', () => setLive('on', 'Live: watching local data'))
  events.addEventListener('error', () => setLive('off', 'Live updates paused; retrying'))
  events.addEventListener('project_changed', event => {
    let digest = null
    try { digest = JSON.parse(event.data).digest }
    catch {}
    const route = parseRoute(location.hash)
    if (route.digest && digest && route.digest !== digest) return
    clearTimeout(state.pendingRefresh)
    state.pendingRefresh = setTimeout(() => {
      // Re-rendering would throw away what is being typed or ticked; say so and wait for Refresh.
      if (hasDraft()) return setLive('on', 'Data changed; press Refresh when done')
      render({ quiet: true })
    }, 400)
  })
}

window.addEventListener('hashchange', () => {
  state.archive = null
  render()
})
document.querySelector('#refresh').addEventListener('click', () => render())
render()
