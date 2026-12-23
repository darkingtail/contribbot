// Loaded before the data view's own app.js. The view talks to /api/v1 with fetch and EventSource;
// a plugin panel has neither to 127.0.0.1, so both go through this plugin's worker instead. The
// view's files are used unchanged. Read-only: writes are refused here and the worker only reads.
{
  const api = '/api/v1/'
  const nativeFetch = window.fetch.bind(window)
  const json = (status, body) => new Response(body, { status, headers: { 'content-type': 'application/json' } })

  window.fetch = async (input, init) => {
    if (typeof input !== 'string' || !input.startsWith(api)) return nativeFetch(input, init)
    if ((init?.method ?? 'GET') !== 'GET') {
      return json(405, JSON.stringify({ error: { code: 'read_only', message: 'The Orca panel is read-only. Use the browser view or the agent.' } }))
    }
    const { status, body } = await window.orca.plugin.request('api.read', { path: input })
    return json(status, body)
  }

  window.EventSource = class PanelEvents extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSED = 2
    readyState = 0

    constructor() {
      super()
      this.subscriptions = [
        window.orca.plugin.on('project_changed', ({ data }) => this.dispatchEvent(new MessageEvent('project_changed', { data }))),
        window.orca.plugin.on('events.state', ({ connected }) => this.update(connected)),
      ]
      this.follow()
      this.timer = setInterval(() => this.follow(), 30_000)
    }

    follow() {
      window.orca.plugin.request('events.follow').then(({ connected }) => this.update(connected), () => this.update(false))
    }

    update(connected) {
      const next = connected ? 1 : 0
      if (next === this.readyState && connected) return
      this.readyState = next
      this.dispatchEvent(new Event(connected ? 'open' : 'error'))
    }

    close() {
      clearInterval(this.timer)
      for (const subscription of this.subscriptions) subscription.dispose()
      this.readyState = 2
    }
  }
}
