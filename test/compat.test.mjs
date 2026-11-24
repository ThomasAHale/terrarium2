// lib/dsh-compat.js: the one place Terrarium touches dsh.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerBridge, sessionApi, BRIDGE_PATH } from '../lib/dsh-compat.js'

test('selectModel keeps the user\'s default model: the previous default is saved again after each pick, picks in order', async () => {
  let current = { provider: 'deepseek', model: 'flash' }
  const saves = []
  const defaults = { currentSelection: () => ({ ...current }), saveSelection: async (s) => { saves.push(s); current = s } }
  const picked = []
  const controller = { selectModel: async (r) => { picked.push(r.model); current = { provider: r.provider, model: r.model }; await new Promise((x) => setTimeout(x, 5)) } }
  const api = sessionApi(controller, defaults)
  await Promise.all([api.selectModel({ sessionId: 'a', provider: 'p', model: 'm1' }), api.selectModel({ sessionId: 'b', provider: 'p', model: 'm2' })])
  assert.deepEqual(picked, ['m1', 'm2'])
  assert.deepEqual(current, { provider: 'deepseek', model: 'flash' })
  assert.deepEqual(saves, [{ provider: 'deepseek', model: 'flash' }, { provider: 'deepseek', model: 'flash' }])
})

test('the bridge mounts one POST route on dsh\'s connection service and answers JSON', async () => {
  let route
  const connection = { registerFetchRoute: (_c, r) => { route = r } }
  const ctx = { inject: (names, cb) => cb({ connection }) }
  assert.equal(registerBridge(ctx, async (env) => ({ status: env.path === '/api/state' ? 200 : 404, body: { echo: env.method } })), true)
  assert.equal(route.path, BRIDGE_PATH)
  assert.deepEqual(route.methods, ['POST'])
  const res = await route.fetch(new Request('http://x' + BRIDGE_PATH, { method: 'POST', body: JSON.stringify({ method: 'GET', path: '/api/state' }) }))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { echo: 'GET' })
  assert.equal((await route.fetch(new Request('http://x', { method: 'POST', body: 'nope' }))).status, 400)
  assert.equal(registerBridge({ get: () => null }, async () => ({})), false)
})

test('read-only roles: no dsh preset of that name, so the session\'s sandbox mode is set directly', async () => {
  const { applyPermission } = await import('../lib/dsh-compat.js')
  const calls = []
  const presets = { names: ['workspace-write', 'danger-full-access'], set: (s, n) => calls.push(['preset', n]) }
  await applyPermission(presets, { id: 's' }, 'workspace-write')
  await applyPermission(presets, { id: 's' }, 'read-only', async () => ({ setSandboxMode: (s, m) => calls.push(['sandbox', m]) }))
  assert.deepEqual(calls, [['preset', 'workspace-write'], ['sandbox', 'read-only']])
})
