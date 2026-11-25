// Terrarium SDK (SPEC §7.4): drive an office from code. Same HTTP API the UI and CLI use.
//   import { connect } from 'terrarium/sdk'
//   const office = connect()                         // local host on 127.0.0.1:47900
//   const remote = connect({ url, token })           // phone / other machine (remote token)
//   await office.task.create({ title: 'Fix login', priority: 1, role: 'Coder' })

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The local API token (SPEC §9) the host writes to <DSH_HOME>/terrarium/api-token; '' when absent. */
export function localToken(env = process.env) {
  try { return readFileSync(join(env.DSH_HOME || join(homedir(), '.dsh'), 'terrarium', 'api-token'), 'utf8').trim() } catch { return '' }
}

const isLoopback = (url) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url)

// the local token is sent only to this machine; a remote office needs its own token
export function connect({ url = process.env.TERRARIUM_URL || 'http://127.0.0.1:47900', token = process.env.TERRARIUM_TOKEN || (isLoopback(url) ? localToken() : ''), fetchImpl = globalThis.fetch } = {}) {
  const base = url.replace(/\/+$/, '')
  async function call(method, path, body) {
    const headers = { 'x-terrarium': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) }
    let res
    try { res = await fetchImpl(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) }
    catch (e) { throw new Error(`Terrarium host not running at ${base} (${e.cause?.code ?? e.message})`) }
    if (res.status === 204) return null
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
    return json
  }
  return {
    call,
    office: {
      status: () => call('GET', '/api/state'),
      set: (patch) => call('PATCH', '/api/office', patch),
    },
    task: {
      create: (task) => call('POST', '/api/tasks', task).then((j) => j.task),
      update: (id, patch) => call('PATCH', `/api/tasks/${encodeURIComponent(id)}`, patch).then((j) => j.task),
      handoff: (id, result, note = '') => call('POST', `/api/tasks/${encodeURIComponent(id)}/handoff`, { result, note }).then((j) => j.task),
      record: (id, offset = 0) => call('GET', `/api/tasks/${encodeURIComponent(id)}/long?offset=${offset}`),
    },
    inbox: {
      answer: (id, answer) => call('POST', `/api/inbox/${encodeURIComponent(id)}/answer`, { answer }).then((j) => j.item),
    },
    advisor: {
      /** A message to the Advisor; it answers with a message to "user". */
      send: (text) => call('POST', '/api/messages', { to: 'Advisor', text }).then((j) => j.message),
    },
    goal: (title, taskIds) => call('PUT', '/api/goal', title ? { title, taskIds } : null),
    stop: () => call('POST', '/api/stop', {}),
    resume: () => call('POST', '/api/resume', {}),
  }
}
