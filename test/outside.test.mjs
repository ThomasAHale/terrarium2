// Outside access: GitHub webhook, SDK, ACP bridge to the Advisor, Python SDK syntax.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { createHmac } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { openStore } from '../lib/store.js'
import { createApi } from '../lib/api.js'
import { connect } from '../lib/sdk.js'
import { createBridge } from '../bin/terrarium-acp.mjs'

async function office(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tr-outside-'))
  const store = openStore(join(dir, 'o.jsonl'))
  for (const name of ['Advisor', 'Coder']) store.append('role.saved', { name, description: '' }, 'system')
  const api = createApi({ store, profiles: join(dir, 'm.json'), port: 0, ...extra })
  await api.ready
  t.after(async () => { await api.close(); rmSync(dir, { recursive: true, force: true }) })
  return { store, api }
}

const post = (port, path, raw, headers) => new Promise((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port, method: 'POST', path, headers: { host: 'example.ngrok.app', 'content-type': 'application/json', ...headers } }, (res) => {
    let text = ''; res.on('data', (c) => { text += c }); res.on('end', () => resolve({ status: res.statusCode, text }))
  })
  r.on('error', reject); r.write(raw); r.end()
})

test('GitHub webhook: a signed "issue opened" becomes a task (signed-off when the gate is on); bad signatures are refused', async (t) => {
  const { store, api } = await office(t, { webhookSecret: 'shh' })
  const body = JSON.stringify({ action: 'opened', issue: { number: 7, title: 'Buy button broken', body: 'Steps…', html_url: 'https://github.com/o/r/issues/7' } })
  const sig = 'sha256=' + createHmac('sha256', 'shh').update(body).digest('hex')
  assert.equal((await post(api.port, '/webhook/github', body, { 'x-github-event': 'issues', 'x-hub-signature-256': 'sha256=nope' })).status, 401)
  const ok = await post(api.port, '/webhook/github', body, { 'x-github-event': 'issues', 'x-hub-signature-256': sig })
  assert.equal(ok.status, 201)
  const task = store.state.tasks[JSON.parse(ok.text).task]
  assert.equal(task.title, 'Buy button broken')
  assert.equal(task.status, 'proposed')
  assert.deepEqual(task.attachments, [{ name: 'issue #7', ref: 'https://github.com/o/r/issues/7' }])
  assert.ok(Object.values(store.state.inbox).some((i) => i.kind === 'signoff' && i.taskId === task.id))
  const ping = JSON.stringify({ zen: 'x' })
  assert.equal((await post(api.port, '/webhook/github', ping, { 'x-github-event': 'ping', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'shh').update(ping).digest('hex') })).status, 200)
})

test('SDK: the spec\'s methods drive the office over HTTP', async (t) => {
  const { store, api } = await office(t)
  const sdk = connect({ url: `http://127.0.0.1:${api.port}`, token: "" })
  const task = await sdk.task.create({ title: 'From code', priority: 1 })
  assert.equal(task.priority, 1)
  assert.equal((await sdk.task.update(task.id, { priority: 0 })).priority, 0)
  const msg = await sdk.advisor.send('What is blocked?')
  assert.equal(store.state.messages[msg.id].to, 'Advisor')
  await sdk.stop(); assert.equal(store.state.office.stopped, true)
  await sdk.resume()
  assert.ok((await sdk.office.status()).state.tasks[task.id])
  await assert.rejects(connect({ url: 'http://127.0.0.1:1' }).office.status(), /not running/)
})

test('ACP bridge: a prompt reaches the Advisor and its reply streams back', async (t) => {
  const { store, api } = await office(t)
  store.append('staff.hired', { id: 'S-1', name: 'Advisor', role: 'Advisor' }, 'user')
  const out = []
  const handle = createBridge({ office: connect({ url: `http://127.0.0.1:${api.port}`, token: "" }), write: (m) => out.push(m), pollMs: 20, waitMs: 5000 })
  await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
  await handle({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '.', mcpServers: [] } })
  const sessionId = out[1].result.sessionId
  setTimeout(() => store.append('message.added', { id: 'M-9', to: 'user', text: 'Nothing is blocked.' }, 'S-1'), 100)
  await handle({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Status?' }] } })
  assert.equal(Object.values(store.state.messages).find((m) => m.to === 'Advisor').text, 'Status?')
  const chunk = out.find((m) => m.method === 'session/update')
  assert.equal(chunk.params.update.content.text.trim(), 'Nothing is blocked.')
  assert.deepEqual(out.at(-1), { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } })
})

test('Python SDK compiles', () => {
  let python = 'python'
  try { execFileSync(python, ['--version']) } catch { return }
  execFileSync(python, ['-m', 'py_compile', join(process.cwd(), 'python', 'terrarium.py')])
})

test('GitHub webhook: an opened pull request becomes a review task', async (t) => {
  const { store, api } = await office(t, { webhookSecret: 'shh' })
  store.append('role.saved', { name: 'Reviewer', description: '' }, 'system')
  store.append('office.set', { gate: 'off' }, 'user')
  const body = JSON.stringify({ action: 'opened', pull_request: { number: 3, title: 'Faster join', body: 'x', html_url: 'https://github.com/o/r/pull/3' } })
  const sig = 'sha256=' + createHmac('sha256', 'shh').update(body).digest('hex')
  const r = await post(api.port, '/webhook/github', body, { 'x-github-event': 'pull_request', 'x-hub-signature-256': sig })
  assert.equal(r.status, 201)
  const task = store.state.tasks[JSON.parse(r.text).task]
  assert.equal(task.title, 'Review: Faster join')
  assert.deepEqual(task.route, ['Reviewer', 'Advisor'])
  assert.equal(task.status, 'ready')
})

test('terrarium run with an Advisor: the goal goes to the Advisor, the run follows the goal bar and prints a report', async (t) => {
  const { store, api } = await office(t)
  store.append('staff.hired', { id: 'S-1', name: 'Advisor', role: 'Advisor' }, 'user')
  // a stand-in Advisor: plans two tasks and the goal bar when the goal arrives, then the work finishes
  store.subscribe((state, ev) => {
    if (ev.type !== 'message.added' || ev.data.to !== 'Advisor') return
    setTimeout(() => {
      store.append('task.created', { id: 'T-1', title: 'Part one', status: 'ready' }, 'S-1')
      store.append('task.created', { id: 'T-2', title: 'Part two', status: 'ready' }, 'S-1')
      store.append('goal.set', { title: 'Ship', taskIds: ['T-1', 'T-2'] }, 'S-1')
      setTimeout(() => { for (const id of ['T-1', 'T-2']) store.append('task.updated', { id, patch: { status: 'done', summary: `${id} finished` } }, 'system') }, 60)
    }, 20)
  })
  const { main } = await import('../bin/terrarium.mjs')
  const lines = []
  const code = await main(['run', 'Ship the lobby', '--json', '--url', `http://127.0.0.1:${api.port}`], { TERRARIUM_POLL_MS: '20', DSH_HOME: join(tmpdir(), 'tr-no-home') }, (l) => lines.push(l))
  assert.equal(code, 0)
  assert.match(Object.values(store.state.messages)[0].text, /Goal: Ship the lobby/)
  const { report } = JSON.parse(lines.at(-1))
  assert.deepEqual(report.tasks.map((x) => [x.id, x.status, x.summary]), [['T-1', 'done', 'T-1 finished'], ['T-2', 'done', 'T-2 finished']])
})

test('MCP import: Claude Code and Codex servers become dsh MCP manager entries; secrets become credential references', async () => {
  const { findServers, importOps, codexServers } = await import('../lib/mcp-import.js')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'tr-home-'))
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'gh-mcp'], env: { GITHUB_TOKEN: 'ghp_real', MODE: 'x' } }, terrarium: { type: 'http', url: 'http://127.0.0.1:47900/mcp/abc' } } }))
  mkdirSync(join(home, '.codex'))
  writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.docs]\ncommand = "docs-mcp"\nargs = ["--fast"]\n\n[mcp_servers.docs.env]\nDOCS_KEY = "k"\n')
  assert.deepEqual(codexServers('[mcp_servers.a]\nurl = "http://x/mcp"\n'), { a: { url: 'http://x/mcp' } })
  const ops = importOps(findServers({ home }))
  assert.deepEqual(ops.map((o) => o.path[1]).sort(), ['docs', 'github'])
  const gh = ops.find((o) => o.path[1] === 'github').value
  assert.deepEqual(gh.env, { GITHUB_TOKEN: '${credential:GITHUB_TOKEN}', MODE: 'x' })
  assert.equal(ops.find((o) => o.path[1] === 'docs').value.env.DOCS_KEY, '${credential:DOCS_KEY}')
  rmSync(home, { recursive: true, force: true })
})

test('the local API token is only sent to this machine, never to a remote office', async () => {
  const seen = []
  const fetchImpl = async (u, init) => { seen.push([u, init.headers.authorization]); return { status: 200, ok: true, json: async () => ({ state: {} }) } }
  const { connect: c } = await import('../lib/sdk.js')
  await c({ url: 'http://100.64.1.2:47900', fetchImpl }).office.status()
  assert.equal(seen[0][1], undefined, 'no token to a remote address unless given one')
  await c({ url: 'http://100.64.1.2:47900', token: 'remote-tok', fetchImpl }).office.status()
  assert.equal(seen[1][1], 'Bearer remote-tok')
})

test('full access: Claude Code bypasses permissions and Codex runs danger-full-access; off falls back to role modes', async () => {
  const { cliArgs } = await import('../lib/agents.js')
  assert.ok(cliArgs('claude-code', { write: true, full: true }).join(' ').includes('--permission-mode bypassPermissions'))
  assert.ok(cliArgs('claude-code', { write: true }).join(' ').includes('--permission-mode acceptEdits'))
  assert.ok(cliArgs('codex', { write: true, full: true }).join(' ').includes('-s danger-full-access'))
  assert.ok(cliArgs('codex', { write: false }).join(' ').includes('-s read-only'))
})
