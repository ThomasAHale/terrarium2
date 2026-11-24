// Tests for the spec-gap pass (CONTRACTS.md section 15): messages, delegation and the sign-off gate,
// capacity, provider limits, local engines, revert-on-break, the Codex hook file, procedures, roles,
// the token meter and overdue sorting. Host tests use the same dsh stubs as host.test.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const stub = code => 'data:text/javascript,' + encodeURIComponent(code)
const STUBS = {
  '@deepseek-ai/schemastery': stub('const c = new Proxy(function () {}, { get: () => c, apply: () => c }); export default { object: () => c, string: () => c, number: () => c }'),
  '@deepseek-ai/dsh-tools': stub('export const defineTool = t => t'),
}
registerHooks({ resolve: (spec, ctx, next) => (STUBS[spec] ? { url: STUBS[spec], shortCircuit: true } : next(spec, ctx)) })
const host = await import('../lib/host.js')
const { openStore } = await import('../lib/store.js')
const { createApi } = await import('../lib/api.js')
const { createRunner } = await import('../lib/runner.js')
const { candidates, pickNext } = await import('../lib/dispatcher.js')
const { runCli } = await import('../lib/agents.js')
const git = await import('../lib/git.js')

const wait = (ms = 30) => new Promise(r => setTimeout(r, ms))
const until = async (fn, ms = 10_000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await wait(25) } }
const tmp = (t, prefix = 'tr-gaps-') => { const d = mkdtempSync(join(tmpdir(), prefix)); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })); return d }
const freePort = () => new Promise(res => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) }) })

function fakeCtx(disposers, tools, services = {}) {
  const ctx = {
    ...services,
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    tools: { register: def => { tools[def.name] = args => def.execute(args) } },
    get: name => services[name],
    inject: (names, cb) => { if (names.every(n => services[n])) cb(ctx) },
  }
  return ctx
}

async function boot(t, { withApi = false } = {}) {
  const dir = tmp(t, 'tr-gaps-host-')
  const disposers = [], tools = {}
  const port = withApi ? await freePort() : 0
  const { store } = await host.startOffice(fakeCtx(disposers, tools), { office: 'test', port, dataDir: dir })
  t.after(async () => { for (const d of disposers.reverse()) await d() })
  const hire = async (name, role) => /\((S-\d+)\)/.exec(await tools.terrarium_join({ name, role }))[1]
  const api = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-terrarium': '1', 'content-type': 'application/json', authorization: `Bearer ${readFileSync(join(dir, 'api-token'), 'utf8').trim()}` }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, json: text ? JSON.parse(text) : null }
  }
  if (withApi) await wait(100)
  return { tool: tools, store, hire, api, dir }
}

// ---- 1. messages ----

test('terrarium_message reaches a staff id, a role, lead, Advisor, all and user; unknown recipients are refused; overview delivers unread once', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  const res = await hire('Res 1', 'Researcher')
  const sent = async to => { const out = await tool.terrarium_message({ staffId: coder, to, text: `hi ${to}` }); return { out, m: Object.values(store.state.messages).at(-1) } }

  assert.equal((await sent(res)).m.to, res)
  assert.equal((await sent('Researcher')).m.to, 'Researcher')
  const lead = await sent('lead')
  assert.equal(lead.m.to, adv, 'lead resolves to the sender\'s reportsTo')
  assert.equal(lead.m.from, coder)
  assert.equal((await sent('Advisor')).m.to, 'Advisor')
  assert.equal((await sent('all')).m.to, 'all')
  assert.equal((await sent('user')).m.to, 'user')
  const before = Object.keys(store.state.messages).length
  assert.match(await tool.terrarium_message({ staffId: coder, to: 'nobody', text: 'x' }), /error: unknown recipient nobody/)
  assert.match(await tool.terrarium_message({ staffId: adv, to: 'lead', text: 'x' }), /error: you have no Lead/)
  assert.match(await tool.terrarium_message({ staffId: coder, to: res, text: '  ' }), /error: text is empty/)
  assert.equal(Object.keys(store.state.messages).length, before, 'refused messages are not stored')

  // the Researcher sees the id-addressed, role-addressed and "all" messages once; the Advisor's own are not echoed
  const first = await tool.terrarium_overview({ staffId: res })
  assert.match(first, /Messages for you:/)
  assert.match(first, /from Coder 1: hi Researcher/)
  assert.match(first, /from Coder 1: hi all/)
  assert.doesNotMatch(first, /hi Advisor/)
  assert.doesNotMatch(await tool.terrarium_overview({ staffId: res }), /Messages for you/, 'read messages are not shown again')
})

test('runner: a message is delivered to a busy native recipient when their turn ends (onIdle), at once to an idle one', async (t) => {
  const dir = tmp(t)
  const store = openStore(join(dir, 'o.jsonl'))
  for (const name of ['Advisor', 'Coder']) store.append('role.saved', { name, description: name }, 'system')
  const idle = new Map(), prompts = []
  const controller = {
    create: async r => ({ sessionId: r.sessionId }), rename: async () => {}, selectModel: async () => {},
    prompt: async r => { prompts.push(r.content[0].text); return {} },
    resolveAgent: async id => ({ agent: { whenIdle: () => new Promise(r => idle.set(id, r)) } }),
  }
  const runner = createRunner({ store, controller, debounceMs: 1e6 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Coder 1', role: 'Coder', model: 'p/m' }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'Advisor', role: 'Advisor', model: 'p/m' }, 'user')
  await runner.send('S-1', 'start working')
  assert.ok(runner.busy.has('S-1'))
  store.append('message.added', { id: 'M-1', to: 'S-1', text: 'which port?' }, 'S-2')
  await wait()
  assert.equal(prompts.filter(p => /Message M-1/.test(p)).length, 0, 'held back while the turn runs')
  idle.get(store.state.staff['S-1'].sessionId)()
  await until(() => prompts.some(p => /Message M-1 from Advisor: which port\? \(reply with terrarium_message to S-2\)/.test(p)))
  // an idle recipient (the Advisor) gets a role-addressed message immediately; the sender is skipped
  store.append('message.added', { id: 'M-2', to: 'Advisor', text: 'done' }, 'S-1')
  await until(() => prompts.some(p => /Message M-2 from Coder 1/.test(p)))
  assert.equal(prompts.filter(p => /Message M-2/.test(p)).length, 1)
})

// ---- 2. delegation and the sign-off gate ----

test('terrarium_create_task waitFor delegates: the caller\'s task waits for the new one and the caller goes idle', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  store.append('office.set', { gate: 'off' }, 'user')
  await tool.terrarium_create_task({ staffId: adv, title: 'Big thing', scope: 'a/**' })
  await tool.terrarium_next_task({ staffId: coder })
  assert.equal(store.state.tasks['T-1'].status, 'in_progress')
  const out = await tool.terrarium_create_task({ staffId: coder, title: 'Helper', scope: 'b/**', waitFor: 'true' })
  assert.match(out, /created T-2 \(ready\); T-1 now waits/)
  const t1 = store.state.tasks['T-1']
  assert.deepEqual(t1.dependsOn, ['T-2'])
  assert.equal(t1.status, 'ready')
  assert.equal(t1.assignee, coder, 'stays theirs')
  assert.equal(store.state.staff[coder].status, 'idle')
  assert.match(await tool.terrarium_next_task({ staffId: coder }), /TASK T-2/, 'the helper comes first; T-1 is blocked by its dependency')
  // without waitFor nothing is delegated
  assert.match(await tool.terrarium_create_task({ staffId: adv, title: 'Plain', waitFor: 'false' }), /^created T-3 \(ready\)$/)
})

test('sign-off gate: on proposes everything, over_budget only P0 or past 80% of the cap, off nothing', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const mk = async (title, priority = 2) => /\((\w+)\)/.exec(await tool.terrarium_create_task({ staffId: adv, title, priority }))[1]
  store.append('office.set', { gate: 'on' }, 'user')
  assert.equal(await mk('on'), 'proposed')
  assert.equal(Object.values(store.state.inbox).filter(i => i.kind === 'signoff').length, 1)
  store.append('office.set', { gate: 'off' }, 'user')
  assert.equal(await mk('off', 0), 'ready', 'off: even P0 goes straight through')
  store.append('office.set', { gate: 'over_budget', dailyBudgetUsd: 10 }, 'user')
  assert.equal(await mk('ob p2'), 'ready')
  assert.equal(await mk('ob p0', 0), 'proposed')
  store.append('task.spend', { id: 'T-1', usd: 7 }, 'system')
  assert.equal(await mk('ob 70%'), 'ready', 'under 80% of the cap')
  store.append('task.spend', { id: 'T-1', usd: 1.5 }, 'system')
  assert.equal(await mk('ob 85%'), 'proposed', 'spend passed 80% of the cap')
})

// ---- 3. capacity ----

test('capacity 2 lets next_task hand out a second task, capacity 1 does not', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const one = await hire('Coder 1', 'Coder')
  const two = await hire('Coder 2', 'Coder')
  store.append('office.set', { gate: 'off' }, 'user')
  for (const s of ['a', 'b', 'c', 'd', 'e']) await tool.terrarium_create_task({ staffId: adv, title: s, scope: `${s}/**` })
  store.append('staff.updated', { id: two, capacity: 2 }, 'user')
  assert.match(await tool.terrarium_next_task({ staffId: one }), /TASK T-1/)
  assert.match(await tool.terrarium_next_task({ staffId: one }), /already have T-1 in progress/)
  assert.match(await tool.terrarium_next_task({ staffId: two }), /TASK T-2/)
  assert.match(await tool.terrarium_next_task({ staffId: two }), /TASK T-3/, 'a second one')
  assert.match(await tool.terrarium_next_task({ staffId: two }), /already have/, 'but not a third')
  assert.equal(Object.values(store.state.tasks).filter(x => x.assignee === two && x.status === 'in_progress').length, 2)
})

test('API: capacity is 1 to 5, providerLimit is a positive integer', async (t) => {
  const dir = tmp(t)
  const store = openStore(join(dir, 'o.jsonl'))
  store.append('role.saved', { name: 'Coder', description: '' }, 'system')
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder' }, 'user')
  const api = createApi({ store, profiles: join(dir, 'm.json'), port: 0 })
  await api.ready
  t.after(() => api.close())
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${api.port}${path}`, { method, headers: { 'x-terrarium': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, json: await res.json() }
  }
  assert.equal((await call('PATCH', '/api/staff/S-1', { capacity: 3 })).json.staff.capacity, 3)
  assert.equal((await call('PATCH', '/api/staff/S-1', { capacity: 6 })).status, 400)
  assert.equal((await call('PATCH', '/api/staff/S-1', { capacity: 0 })).status, 400)
  assert.equal((await call('PATCH', '/api/office', { providerLimit: 2 })).json.office.providerLimit, 2)
  assert.equal((await call('PATCH', '/api/office', { providerLimit: 0 })).status, 400)

  // 8. procedure endpoint, roles PUT / DELETE, messages
  const proc = await call('POST', '/api/tasks', { title: 'Ship the lobby' })
  const id = proc.json.task.id
  const made = await call('POST', `/api/tasks/${id}/procedure`)
  assert.equal(made.status, 200)
  assert.equal(made.json.message.to, 'Advisor')
  assert.match(made.json.message.text, new RegExp(`Turn ${id} "Ship the lobby" into a reusable procedure.*terrarium_save_role`))
  assert.equal((await call('POST', '/api/tasks/T-99/procedure')).status, 404)

  const put = await call('PUT', '/api/roles/Scout', { description: 'Scouts maps.', canTake: ['research'], permission: 'read-only' })
  assert.equal(put.json.role.permission, 'read-only')
  assert.deepEqual(store.state.roles.Scout.canTake, ['research'])
  assert.equal((await call('PUT', '/api/roles/Scout', { description: 'Scouts more.' })).json.role.permission, 'read-only', 'an edit keeps what it did not mention')
  assert.equal((await call('PUT', '/api/roles/Bad!', { description: '' })).status, 400)
  assert.equal((await call('PUT', '/api/roles/Scout', { permission: 'root' })).status, 400)
  store.append('staff.hired', { id: 'S-2', name: 'Scout 1', role: 'Scout' }, 'user')
  const refused = await call('DELETE', '/api/roles/Scout')
  assert.equal(refused.status, 400)
  assert.match(refused.json.error, /still holds that role/)
  store.append('staff.left', { id: 'S-2' }, 'user')
  assert.equal((await call('DELETE', '/api/roles/Scout')).status, 200)
  assert.ok(!store.state.roles.Scout)
  assert.equal((await call('DELETE', '/api/roles/Scout')).status, 404)

  assert.equal((await call('POST', '/api/messages', { to: 'S-1', text: 'hello' })).status, 201)
  assert.equal(store.state.messages['M-2'].from, 'user')
  assert.equal((await call('POST', '/api/messages', { to: 'ghost', text: 'hello' })).status, 400)
})

test('terrarium_save_role: managers create and edit roles, others and bad input are refused', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  assert.match(await tool.terrarium_save_role({ staffId: coder, name: 'X', description: 'y' }), /not allowed/)
  assert.match(await tool.terrarium_save_role({ staffId: adv, name: 'Map Doctor', description: ' Fixes maps. ', permission: 'read-only', canTake: 'build, review' }), /role Map Doctor saved/)
  const r = store.state.roles['Map Doctor']
  assert.equal(r.description, 'Fixes maps.')
  assert.equal(r.permission, 'read-only')
  assert.deepEqual(r.canTake, ['build', 'review'])
  assert.equal(r.reportsTo, 'Advisor', 'new roles report to the Advisor by default')
  await tool.terrarium_save_role({ staffId: adv, name: 'Map Doctor', description: 'Fixes more.' })
  assert.equal(store.state.roles['Map Doctor'].description, 'Fixes more.')
  assert.match(await tool.terrarium_save_role({ staffId: adv, name: '1bad', description: 'y' }), /role name/)
  assert.match(await tool.terrarium_save_role({ staffId: adv, name: 'Ok', description: 'y', permission: 'root' }), /permission must be/)
})

// ---- 4. provider and local-slot limits ----

function runnerOffice(t, { profiles = [], models, limit }) {
  const dir = tmp(t)
  const store = openStore(join(dir, 'o.jsonl'))
  store.append('role.saved', { name: 'Coder', description: '' }, 'system')
  store.append('office.set', { gate: 'off', ...(limit ? { providerLimit: limit } : {}) }, 'user')
  models.forEach((model, i) => {
    store.append('staff.hired', { id: `S-${i + 1}`, name: `C${i + 1}`, role: 'Coder', model }, 'user')
    store.append('task.created', { id: `T-${i + 1}`, title: `t${i + 1}`, role: 'Coder', scope: [`d${i + 1}/**`] }, 'user')
  })
  const prompts = []
  const controller = {
    create: async r => ({ sessionId: r.sessionId }), rename: async () => {}, selectModel: async () => {},
    prompt: async r => { prompts.push(r.sessionId); return {} },
    resolveAgent: async () => ({ agent: { whenIdle: () => new Promise(() => {}) } }),
  }
  const runner = createRunner({ store, controller, debounceMs: 1e6, getProfiles: () => profiles })
  t.after(() => runner.dispose())
  return { store, runner, prompts }
}

test('runner tick: office.providerLimit caps how many staff run on one provider', async (t) => {
  const { runner, prompts } = runnerOffice(t, { models: ['p/a', 'p/b', 'p/c', 'q/a'], limit: 2 })
  runner.tick(); await wait()
  assert.equal(prompts.length, 3, 'two on p, one on q')
  assert.equal(runner.busy.has('S-3'), false)
  assert.equal(runner.busy.has('S-4'), true, 'another provider is not held back')
})

test('runner tick: the default provider limit is 4', async (t) => {
  const { runner, prompts } = runnerOffice(t, { models: ['p/a', 'p/b', 'p/c', 'p/d', 'p/e'] })
  runner.tick(); await wait()
  assert.equal(prompts.length, 4)
})

test('runner tick: a local engine\'s slots cap its staff below the office limit', async (t) => {
  const one = runnerOffice(t, { profiles: [{ name: 'Qwen', engine: 'llama.cpp', slots: 1 }], models: ['tr-qwen/Qwen', 'tr-qwen/Qwen', 'p/x'] })
  one.runner.tick(); await wait()
  assert.equal(one.prompts.length, 2, 'one slot: one local run, plus the other provider')
  const two = runnerOffice(t, { profiles: [{ name: 'Qwen', engine: 'llama.cpp', slots: 2 }], models: ['tr-qwen/Qwen', 'tr-qwen/Qwen', 'tr-qwen/Qwen'] })
  two.runner.tick(); await wait()
  assert.equal(two.prompts.length, 2)
})

// ---- 5. local engines: clash, status, self-test, restart when free ----

// A fake OpenAI-compatible server: /health, and /v1/chat/completions that calls the tool when `callTools` is on.
async function fakeModelServer(t) {
  const state = { callTools: true, hits: 0 }
  const srv = createServer((req, res) => {
    if (req.url === '/health') { res.end('ok'); return }
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      state.hits++
      state.lastBody = body ? JSON.parse(body) : null
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: state.callTools ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] } : { role: 'assistant', content: 'Sunny.' } }] }))
    })
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  state.port = srv.address().port
  return state
}

// A local profile whose "engine" is just an idling node process; the fake server plays the model.
const idleEngine = (name, port, extra = {}) => ({
  name, kind: 'local', engine: 'custom', bin: process.execPath, port,
  settings: [{ name: 'e', flag: '-e', type: 'toggle', enabled: true }, { name: 's', flag: 'setInterval(()=>{},1e5)', type: 'toggle', enabled: true }],
  ...extra,
})

test('local engines: a second engine is refused unless both allow running together; status reports health', async (t) => {
  const a = await fakeModelServer(t), b = await fakeModelServer(t)
  const { api, dir } = await boot(t, { withApi: true })
  const put = (pa, pb) => api('PUT', '/api/models', { profiles: [idleEngine('A', a.port, pa), idleEngine('B', b.port, pb)] })
  assert.equal((await put({}, {})).status, 200)
  assert.equal((await api('POST', '/api/models/A/start')).status, 200)
  const clash = await api('POST', '/api/models/B/start')
  assert.equal(clash.status, 400)
  assert.match(clash.json.error, /A is running; stop it first/)
  let status = (await api('GET', '/api/models/status')).json
  assert.deepEqual([status.A.running, status.A.healthy, status.A.port, status.B.running, status.B.healthy], [true, true, a.port, false, false])
  // only A allowing it is not enough
  await put({ allowTogether: true }, {})
  assert.equal((await api('POST', '/api/models/B/start')).status, 400)
  await put({ allowTogether: true }, { allowTogether: true })
  assert.equal((await api('POST', '/api/models/B/start')).status, 200)
  status = (await api('GET', '/api/models/status')).json
  assert.equal(status.A.running && status.B.running, true)
  assert.equal((await api('POST', '/api/models/A/stop')).status, 200)
  assert.equal((await api('GET', '/api/models/status')).json.A.running, false)
  assert.ok(existsSync(join(dir, 'models.json')))
})

test('self-test: reports whether the engine called the tool, and stores toolCalling on the profile', async (t) => {
  const srv = await fakeModelServer(t)
  const { api } = await boot(t, { withApi: true })
  await api('PUT', '/api/models', { profiles: [idleEngine('A', srv.port)] })
  const early = await api('POST', '/api/models/A/selftest')
  assert.equal(early.status, 400)
  assert.match(early.json.error, /not running/)
  assert.equal((await api('POST', '/api/models/Nope/selftest')).status, 404)
  await api('POST', '/api/models/A/start')
  const yes = await api('POST', '/api/models/A/selftest')
  assert.deepEqual(yes.json, { toolCalling: true, detail: 'called get_weather' })
  assert.equal(srv.lastBody.tools[0].function.name, 'get_weather')
  assert.equal((await api('GET', '/api/models')).json.profiles[0].toolCalling, true)
  srv.callTools = false
  const no = await api('POST', '/api/models/A/selftest')
  assert.deepEqual(no.json, { toolCalling: false, detail: 'answered without calling the tool' })
  assert.equal((await api('GET', '/api/models')).json.profiles[0].toolCalling, false)
})

test('a changed setting restarts a running engine only once nobody is working on it', async (t) => {
  const srv = await fakeModelServer(t)
  const { api, store } = await boot(t, { withApi: true })
  const profile = idleEngine('A', srv.port)
  await api('PUT', '/api/models', { profiles: [profile] })
  await api('POST', '/api/models/A/start')
  store.append('staff.hired', { id: 'S-1', name: 'Local', role: 'Coder', model: 'tr-a/A' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', status: 'in_progress', assignee: 'S-1' }, 'user')
  const changed = { ...profile, settings: [...profile.settings, { name: 'x', flag: '--noop', type: 'toggle', enabled: false }, { name: 'ctx', flag: '--ctx', type: 'toggle', enabled: true }] }
  // an unrelated edit (no argv change) does not restart
  await api('PUT', '/api/models', { profiles: [{ ...profile, note: 'x' }] })
  assert.equal((await api('GET', '/api/models/status')).json.A.restartPending, false)
  await api('PUT', '/api/models', { profiles: [changed] })
  assert.equal((await api('GET', '/api/models/status')).json.A.restartPending, true, 'in use: the restart waits')
  store.append('task.updated', { id: 'T-1', patch: { status: 'done' } }, 'user')
  await api('PUT', '/api/models', { profiles: [changed] }) // saving again re-checks; the supervisor timer does the same
  for (let i = 0; i < 100; i++) { if (!(await api('GET', '/api/models/status')).json.A.restartPending) break; await wait(50) }
  const after = (await api('GET', '/api/models/status')).json.A
  assert.equal(after.restartPending, false)
  assert.equal(after.running, true, 'restarted, not stopped')
})

// ---- 6. revert-on-break and rebasing waiting branches (real git) ----

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()
function repo(t) {
  const dir = tmp(t, 'tr-gaps-git-')
  const r = join(dir, 'project')
  execFileSync('git', ['init', '-q', '-b', 'main', r])
  g(r, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(r, 'a.txt'), 'one\n')
  g(r, 'add', '-A'); g(r, 'commit', '-qm', 'init')
  return { r, root: join(dir, 'tw') }
}

test('git: revertRange undoes a merged range, checkMain runs the check on the project, filesIn lists the range', async (t) => {
  const { r, root } = repo(t)
  const wt = await git.startWorktree(r, 'T-1', { root })
  writeFileSync(join(wt.path, 'b.txt'), 'b\n')
  writeFileSync(join(wt.path, 'c.txt'), 'c\n')
  const out = await git.mergeTask(r, 'T-1', { path: wt.path })
  assert.deepEqual((await git.filesIn(r, out.before, out.after)).sort(), ['b.txt', 'c.txt'])
  assert.equal((await git.checkMain(r, 'node -e "process.exit(0)"')).ok, true)
  const bad = await git.checkMain(r, 'node -e "console.log(\'boom\'); process.exit(3)"')
  assert.equal(bad.ok, false)
  assert.match(bad.output, /boom/)
  await git.revertRange(r, out.before, out.after)
  assert.ok(!existsSync(join(r, 'b.txt')) && !existsSync(join(r, 'c.txt')))
  assert.equal(g(r, 'status', '--porcelain'), '')
  assert.ok(existsSync(join(r, 'a.txt')))
})

test('git: rebaseWorktree brings a waiting branch up to date, commits its leftovers first, and aborts a conflict', async (t) => {
  const { r, root } = repo(t)
  const wait1 = await git.startWorktree(r, 'T-2', { root })
  writeFileSync(join(wait1.path, 'mine.txt'), 'uncommitted\n') // left dirty: committed before the rebase
  writeFileSync(join(r, 'main.txt'), 'm\n'); g(r, 'add', '-A'); g(r, 'commit', '-qm', 'main moves')
  assert.equal(await git.rebaseWorktree(r, wait1.path), true)
  assert.ok(existsSync(join(wait1.path, 'main.txt')), 'has main\'s new file')
  assert.equal(g(wait1.path, 'status', '--porcelain'), '')
  assert.equal(g(wait1.path, 'log', '--format=%s', '-1'), 'terrarium: work in progress before rebase')
  const clash = await git.startWorktree(r, 'T-3', { root })
  writeFileSync(join(clash.path, 'a.txt'), 'theirs\n'); await git.commitAll(clash.path, 'T-3')
  writeFileSync(join(r, 'a.txt'), 'mine\n'); g(r, 'commit', '-qam', 'main edits a')
  assert.equal(await git.rebaseWorktree(r, clash.path), false)
  assert.equal(g(clash.path, 'status', '--porcelain'), '', 'conflict aborted, tree clean')
})

const checkOnMainOnly = 'check.cjs' // fails only in the project itself, where .git is a directory (a worktree's is a file)
function hostRepo(t, ctx) {
  const { r, root } = repo(t)
  writeFileSync(join(r, checkOnMainOnly), "process.exit(require('fs').statSync('.git').isDirectory() ? 1 : 0)\n")
  g(r, 'add', '-A'); g(r, 'commit', '-qm', 'check')
  ctx.store.append('office.set', { gate: 'off', projectDir: r, worktreeRoot: root, checkCommand: `node ${checkOnMainOnly}` }, 'user')
  return { r, root }
}

test('host: a merge that breaks main is reverted and the task reopens as P0 with the reason', async (t) => {
  const ctx = await boot(t)
  const { store, hire } = ctx
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  const { r, root } = hostRepo(t, ctx)
  const wt = await git.startWorktree(r, 'T-1', { root })
  writeFileSync(join(wt.path, 'new.txt'), 'x\n')
  store.append('task.created', { id: 'T-1', title: 'Add new', role: 'Coder', route: ['Coder'], status: 'in_progress', assignee: coder, builtBy: coder, worktree: wt.path, branch: wt.branch }, 'user')
  // the check passes in the worktree (before the merge) and fails on main (after): so the host reverts
  store.append('task.handed_off', { id: 'T-1', from: 'Coder', result: 'done', note: 'ready' }, coder)
  await until(() => store.state.tasks['T-1'].merged === false && store.state.tasks['T-1'].priority === 0 && store.state.tasks['T-1'].status === 'ready')
  const t1 = store.state.tasks['T-1']
  assert.match(t1.summary, /merge was reverted/)
  assert.equal(t1.assignee, coder, 'back to its builder')
  assert.ok(!existsSync(join(r, 'new.txt')), 'main is back to how it was')
  assert.match(g(r, 'log', '--format=%s', '-1'), /^Revert /)
})

test('host: after a merge, waiting branches in a touched scope are rebased and in-progress ones are told to rebase', async (t) => {
  const ctx = await boot(t)
  const { store, hire } = ctx
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  const other = await hire('Coder 2', 'Coder')
  const { r, root } = hostRepo(t, ctx)
  store.append('office.set', { checkCommand: '' }, 'user') // this test is about the rebase, not the check
  const mk = async (id, status, assignee, scope) => {
    const wt = await git.startWorktree(r, id, { root })
    store.append('task.created', { id, title: id, role: 'Coder', route: ['Coder'], status, assignee, builtBy: assignee, scope, worktree: wt.path, branch: wt.branch }, 'user')
    return wt
  }
  const merging = await mk('T-1', 'in_progress', coder, ['shared/**'])
  const waiting = await mk('T-2', 'ready', null, ['shared/**'])
  const working = await mk('T-3', 'in_progress', other, ['shared/**'])
  const unrelated = await mk('T-4', 'ready', null, ['elsewhere/**'])
  mkdirSync(join(merging.path, 'shared')); writeFileSync(join(merging.path, 'shared', 'x.txt'), 'x\n')
  writeFileSync(join(waiting.path, 'own.txt'), 'own\n')
  store.append('task.handed_off', { id: 'T-1', from: 'Coder', result: 'done', note: 'ok' }, coder)
  await until(() => store.state.tasks['T-1'].merged === true)
  await until(() => existsSync(join(waiting.path, 'shared', 'x.txt')) && existsSync(join(waiting.path, 'own.txt'))) // mid-rebase, own work is briefly lifted off
  assert.ok(existsSync(join(waiting.path, 'own.txt')), 'the waiting task kept its own work')
  assert.ok(!existsSync(join(unrelated.path, 'shared', 'x.txt')), 'a task outside the scope is left alone')
  assert.ok(!existsSync(join(working.path, 'shared', 'x.txt')), 'someone\'s worktree is theirs while they work')
  await until(() => Object.values(store.state.messages).some(m => m.to === other))
  const note = Object.values(store.state.messages).find(m => m.to === other)
  assert.match(note.text, /T-1 just merged changes in T-3's scope.*Rebase terrarium\/T-3 onto main/)
})

test('host: a waiting branch that cannot rebase gets a note instead of a broken tree', async (t) => {
  const ctx = await boot(t)
  const { store, hire } = ctx
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  const { r, root } = hostRepo(t, ctx)
  store.append('office.set', { checkCommand: '' }, 'user')
  const a = await git.startWorktree(r, 'T-1', { root }), b = await git.startWorktree(r, 'T-2', { root })
  writeFileSync(join(a.path, 'a.txt'), 'from one\n')
  writeFileSync(join(b.path, 'a.txt'), 'from two\n'); await git.commitAll(b.path, 'T-2 work')
  store.append('task.created', { id: 'T-1', title: 'one', role: 'Coder', route: ['Coder'], status: 'in_progress', assignee: coder, builtBy: coder, scope: ['a.txt'], worktree: a.path, branch: a.branch }, 'user')
  store.append('task.created', { id: 'T-2', title: 'two', role: 'Coder', route: ['Coder'], status: 'ready', scope: ['a.txt'], worktree: b.path, branch: b.branch }, 'user')
  store.append('task.handed_off', { id: 'T-1', from: 'Coder', result: 'done', note: 'ok' }, coder)
  await until(() => /conflicted/.test(store.state.tasks['T-2'].summary))
  assert.equal(g(b.path, 'status', '--porcelain'), '')
})

// ---- 7. the Codex hook file ----

function fakeSpawn(onStart) {
  return (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    child.stdin = { end: () => setImmediate(() => { onStart(opts.cwd, args); child.emit('close', 0) }) }
    child.kill = () => {}
    return child
  }
}

test('runCli writes the Codex hook file for the run, removes it after, and never removes the project\'s own', async (t) => {
  const cwd = tmp(t)
  const hookFile = join(cwd, '.codex', 'hooks.json')
  let during = null, argv = null
  const run = (dir, hookUrl = 'http://127.0.0.1:1/hook/x') => runCli('codex', {
    cwd: dir, input: 'go', hookUrl, resolve: { platform: 'linux' },
    spawn: fakeSpawn((c, args) => { during = existsSync(join(c, '.codex', 'hooks.json')) && JSON.parse(readFileSync(join(c, '.codex', 'hooks.json'), 'utf8')); argv = args }),
    args: (_l, _m, _s, codexHooks) => ['exec', ...(codexHooks ? ['--dangerously-bypass-hook-trust'] : [])],
  })
  await run(cwd)
  assert.ok(during.hooks.PreToolUse, 'the hook file existed while the CLI ran')
  assert.ok(argv.includes('--dangerously-bypass-hook-trust'))
  assert.ok(!existsSync(hookFile), 'removed afterwards')
  // no hook url: nothing is written
  during = null
  await run(cwd, '')
  assert.equal(during, false)
  // the project's own hooks.json is left alone, and trust is not bypassed for it
  mkdirSync(join(cwd, '.codex'), { recursive: true }); writeFileSync(hookFile, '{"own":true}')
  await run(cwd)
  assert.deepEqual(during, { own: true })
  assert.ok(!argv.includes('--dangerously-bypass-hook-trust'))
  assert.equal(readFileSync(hookFile, 'utf8'), '{"own":true}')
})

test('commitAll and changedFiles leave the Codex hook file out', async (t) => {
  const { r, root } = repo(t)
  const wt = await git.startWorktree(r, 'T-1', { root })
  mkdirSync(join(wt.path, '.codex')); writeFileSync(join(wt.path, git.CODEX_HOOK_FILE), '{}')
  writeFileSync(join(wt.path, 'work.txt'), 'w\n')
  assert.deepEqual(await git.changedFiles(r, wt.path), ['work.txt'])
  assert.equal(await git.commitAll(wt.path, 'T-1'), true)
  assert.deepEqual(g(wt.path, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['work.txt'])
  assert.ok(existsSync(join(wt.path, git.CODEX_HOOK_FILE)), 'the file itself is untouched')
  // only the hook file left: nothing worth a commit... but status is dirty, so commitAll commits nothing and stays quiet
  writeFileSync(join(wt.path, 'more.txt'), 'm\n')
  await git.commitAll(wt.path, 'again')
  assert.ok(!g(wt.path, 'ls-files').split('\n').includes(git.CODEX_HOOK_FILE))
})

// ---- 8. token meter and overdue sorting ----

test('runner: the growth of a session\'s token meter over a turn is recorded on the task as spentTokens', async (t) => {
  const dir = tmp(t)
  const store = openStore(join(dir, 'o.jsonl'))
  store.append('role.saved', { name: 'Coder', description: '' }, 'system')
  const idle = new Map(); let total = 100
  const controller = {
    create: async r => ({ sessionId: r.sessionId }), rename: async () => {}, selectModel: async () => {}, prompt: async () => ({}),
    resolveAgent: async id => ({ agent: { session: { id }, whenIdle: () => new Promise(r => idle.set(id, r)) } }),
  }
  const runner = createRunner({ store, controller, debounceMs: 0, tokenMeter: { measure: () => ({ totalTokens: total }) } })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: 'p/m' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait(50)
  store.append('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1')
  const sid = store.state.staff['S-1'].sessionId
  idle.get(sid)() // first turn ends: the baseline (100) is taken, nothing is charged
  await wait(50)
  assert.equal(store.state.tasks['T-1'].spentTokens, undefined)
  total = 350
  idle.get(sid)() // the nudge turn ends 250 tokens later
  await until(() => store.state.tasks['T-1'].spentTokens === 250)
  assert.equal(store.state.tasks['T-1'].spentUsd ?? 0, 0, 'tokens are an estimate: no dollars')
  assert.equal(store.state.spend.usd, 0)
})

test('dispatcher: within a priority, overdue tasks come first; a future due date does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-gaps-disp-'))
  try {
    const store = openStore(join(dir, 'o.jsonl'))
    store.append('role.saved', { name: 'Coder', description: '' }, 'system')
    store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder' }, 'user')
    const mk = (id, extra = {}) => store.append('task.created', { id, title: id, role: 'Coder', scope: [`${id}/**`], ...extra }, 'user')
    mk('T-1')
    mk('T-2', { due: Date.now() + 86_400_000 })
    mk('T-3', { due: Date.now() - 1000 })
    mk('T-4', { due: Date.now() - 5000, priority: 3 })
    assert.deepEqual(candidates(store.state, 'S-1').map(x => x.id), ['T-3', 'T-1', 'T-2', 'T-4'])
    assert.equal(pickNext(store.state, 'S-1').id, 'T-3', 'priority still beats overdue: T-4 is last')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
