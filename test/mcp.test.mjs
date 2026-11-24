import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { createMcp, inputSchema } from '../lib/mcp.js'
import { openStore } from '../lib/store.js'
import { createApi } from '../lib/api.js'

function registry() {
  const calls = []
  const tools = new Map([
    ['terrarium_join', { description: 'join', parameters: { name: { type: 'string', required: true } }, run: async (a) => { calls.push(['join', a]); return 'You are X (S-9)' } }],
    ['terrarium_progress', { description: 'progress', parameters: { staffId: { type: 'string', required: true }, taskId: { type: 'string', required: true }, done: { type: 'string' } }, run: async (a) => { calls.push(['progress', a]); return 'progress saved' } }],
    ['terrarium_boom', { description: 'fails', parameters: {}, run: async () => 'error: nope' }],
  ])
  return { tools, calls }
}
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })

test('inputSchema turns the dsh parameter spec into JSON Schema', () => {
  assert.deepEqual(inputSchema({ a: { type: 'string', required: true, description: 'x' }, b: { type: 'number' }, staffId: { type: 'string', required: true } }, { hide: ['staffId'] }),
    { type: 'object', properties: { a: { type: 'string', description: 'x' }, b: { type: 'number' } }, required: ['a'] })
})

test('a staff token acts as that staff member: staffId is filled in and join is hidden', async () => {
  const { tools, calls } = registry()
  const mcp = createMcp({ tools })
  const { token, revoke } = mcp.issue('S-1')
  const [, init] = await mcp.handle(token, rpc('initialize', { protocolVersion: '2025-03-26' }))
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.equal(init.result.serverInfo.name, 'terrarium')
  assert.deepEqual(await mcp.handle(token, { jsonrpc: '2.0', method: 'notifications/initialized' }), [202, null])
  const [, list] = await mcp.handle(token, rpc('tools/list'))
  assert.deepEqual(list.result.tools.map((t) => t.name), ['terrarium_progress', 'terrarium_boom'])
  assert.ok(!('staffId' in list.result.tools[0].inputSchema.properties))
  const [, call] = await mcp.handle(token, rpc('tools/call', { name: 'terrarium_progress', arguments: { taskId: 'T-1', done: 'x', staffId: 'S-2' } }))
  assert.deepEqual(call.result, { content: [{ type: 'text', text: 'progress saved' }], isError: false })
  assert.deepEqual(calls[0], ['progress', { taskId: 'T-1', done: 'x', staffId: 'S-1' }], 'cannot act as someone else')
  const [, join] = await mcp.handle(token, rpc('tools/call', { name: 'terrarium_join', arguments: { name: 'x' } }))
  assert.equal(join.error.code, -32602)
  const [, boom] = await mcp.handle(token, rpc('tools/call', { name: 'terrarium_boom', arguments: {} }))
  assert.equal(boom.result.isError, true)
  revoke()
  assert.equal((await mcp.handle(token, rpc('ping')))[0], 404, 'revoked when the run ends')
})

test('the office token sees join; batches and unknown methods behave', async () => {
  const { tools } = registry()
  const mcp = createMcp({ tools })
  mcp.issue(null, 'office-token-0123456789')
  const [status, out] = await mcp.handle('office-token-0123456789', [rpc('tools/list', null, 1), rpc('nope', null, 2), { jsonrpc: '2.0', method: 'notifications/x' }])
  assert.equal(status, 200)
  assert.equal(out.length, 2)
  assert.ok(out[0].result.tools.some((t) => t.name === 'terrarium_join'))
  assert.equal(out[1].error.code, -32601)
  assert.equal((await mcp.handle('wrong', rpc('ping')))[0], 404)
})

test('over HTTP: /mcp/<token> answers agents, refuses browsers and GETs, and needs no x-terrarium header', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-mcp-'))
  const store = openStore(join(dir, 'o.jsonl'))
  const { tools, calls } = registry()
  const mcp = createMcp({ tools })
  const { token } = mcp.issue('S-1')
  const api = createApi({ store, profiles: join(dir, 'm.json'), port: 0, mcp })
  await api.ready
  t.after(async () => { await api.close(); rmSync(dir, { recursive: true, force: true }) })
  const post = (path, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const r = request({ host: '127.0.0.1', port: api.port, method: data ? 'POST' : 'GET', path,
      headers: { host: `127.0.0.1:${api.port}`, accept: 'application/json, text/event-stream', ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = ''; res.on('data', (c) => { text += c }); res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }))
    })
    r.on('error', reject); if (data) r.write(data); r.end()
  })
  const ok = await post(`/mcp/${token}`, rpc('tools/call', { name: 'terrarium_progress', arguments: { taskId: 'T-1' } }))
  assert.equal(ok.status, 200)
  assert.equal(ok.json.result.content[0].text, 'progress saved')
  assert.equal(calls.length, 1)
  assert.equal((await post(`/mcp/${token}`, rpc('ping'), { origin: 'https://evil.example' })).status, 403)
  assert.equal((await post(`/mcp/${token}`)).status, 405)
  assert.equal((await post(`/mcp/not-a-real-token-xxxxxxxx`, rpc('ping'))).status, 404)
})

test('boss tools need the boss token; a staff token acts only as people who joined through it, never as a manager', async () => {
  const { createMcp } = await import('../lib/mcp.js')
  const calls = []
  const tools = new Map([
    ['terrarium_join', { description: 'join', parameters: { name: {}, role: {} }, run: (a) => `You are ${a.name} (S-7), role ${a.role}.` }],
    ['terrarium_next_task', { description: 'next', parameters: { staffId: {} }, run: (a) => { calls.push(a.staffId); return 'ok' } }],
    ['terrarium_create_task', { description: 'create', parameters: { staffId: {} }, run: () => 'created' }],
  ])
  const mcp = createMcp({ tools })
  const { token } = mcp.issue(null)
  const { token: boss } = mcp.issue(null, '', { boss: true })
  const call = async (tk, name, args) => (await mcp.handle(tk, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))[1]
  const list = async (tk) => (await mcp.handle(tk, { jsonrpc: '2.0', id: 1, method: 'tools/list' }))[1].result.tools.map((t) => t.name)
  assert.ok(!(await list(token)).includes('terrarium_create_task'))
  assert.ok((await list(boss)).includes('terrarium_create_task'))
  assert.ok((await call(token, 'terrarium_create_task', { staffId: 'S-1' })).error)
  assert.match((await call(token, 'terrarium_join', { name: 'Boss', role: 'Advisor' })).result.content[0].text, /boss token/)
  assert.match((await call(token, 'terrarium_next_task', { staffId: 'S-1' })).result.content[0].text, /join first/)
  await call(token, 'terrarium_join', { name: 'Outside', role: 'Coder' })
  assert.equal((await call(token, 'terrarium_next_task', { staffId: 'S-7' })).result.content[0].text, 'ok')
  assert.equal((await call(boss, 'terrarium_create_task', { staffId: 'S-1' })).result.content[0].text, 'created')
})
