import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/store.js'
import { createRunner, parseRoute, providerConfig, providerOps, providerIdOf, introPrompt } from '../lib/runner.js'

const wait = (ms = 30) => new Promise(r => setTimeout(r, ms))

function fakeController() {
  const calls = []
  const idle = new Map()
  return {
    calls,
    of: (kind) => calls.filter(([k]) => k === kind).map(([, v]) => v),
    create: async (req) => { calls.push(['create', req]); return { sessionId: req.sessionId } },
    rename: async (req) => { calls.push(['rename', req]) },
    selectModel: async (req) => { calls.push(['selectModel', req]); return { selected: req } },
    prompt: async (req) => { calls.push(['prompt', req]); return { accepted: true } },
    resolveAgent: async (id) => ({ agent: { whenIdle: () => new Promise(r => idle.set(id, r)) } }),
    finish: (id) => idle.get(id)?.(),
  }
}

function office(t) {
  const dir = mkdtempSync(join(tmpdir(), 'terrarium-runner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore(join(dir, 'o.jsonl'))
  for (const name of ['Advisor', 'Coder', 'Tester']) store.append('role.saved', { name, description: `${name} job.` }, 'system')
  return store
}

test('a staff member with a model gets their own session on that model and is woken for ready work', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Coder 1', role: 'Coder', model: 'deepseek/deepseek-v4-pro' }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'Idle', role: 'Coder', model: '', paused: true }, 'user')
  store.append('task.created', { id: 'T-1', title: 'Net retries', role: 'Coder' }, 'user')
  await wait()

  assert.equal(controller.of('create').length, 1, 'paused staff are not started')
  assert.deepEqual(controller.of('selectModel')[0], { sessionId: store.state.staff['S-1'].sessionId, provider: 'deepseek', model: 'deepseek-v4-pro' })
  assert.match(controller.of('rename')[0].title, /Terrarium · Coder 1 \(Coder\)/)
  const [first] = controller.of('prompt')
  assert.equal(first.mode, 'queue')
  assert.match(first.content[0].text, /You are Coder 1, staff id S-1/, 'first message introduces them')
  assert.match(first.content[0].text, /T-1 "Net retries".*terrarium_next_task with staffId S-1/s)

  // still running: no second wake while busy, however many events arrive
  store.append('task.created', { id: 'T-2', title: 'Other', role: 'Coder', scope: ['b/**'] }, 'user')
  await wait()
  assert.equal(controller.of('prompt').length, 1)
})

test('an agent that goes quiet holding a task is nudged, at most twice', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: 'p/m' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait()
  store.append('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1')
  const sid = store.state.staff['S-1'].sessionId
  for (let i = 0; i < 4; i++) { controller.finish(sid); await wait() }
  const nudges = controller.of('prompt').filter(p => /still have T-1 "x" in progress/.test(p.content[0].text))
  assert.equal(nudges.length, 2)
})

test('the Advisor hears about hand-offs and answers as one batched update', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Advisor', role: 'Advisor', model: 'p/m' }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'Coder 1', role: 'Coder' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'Net retries', role: 'Coder', status: 'in_progress', assignee: 'S-2', builtBy: 'S-2' }, 'user')
  store.append('task.handed_off', { id: 'T-1', from: 'Coder', result: 'done', note: 'slot held' }, 'S-2')
  await wait()
  const update = controller.of('prompt').map(p => p.content[0].text).find(x => /Office update:/.test(x))
  assert.match(update, /T-1 "Net retries": Coder 1 → done \(slot held\)/)
  assert.match(update, /new task T-1/)
})

test('nothing wakes while the office is stopped; errors land on the staff card', async (t) => {
  const store = office(t)
  const controller = fakeController()
  controller.create = async () => { throw new Error('no workspace') }
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('office.stop', {}, 'user')
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: 'p/m' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait()
  assert.equal(controller.of('prompt').length, 0)
  store.append('office.resume', {}, 'user')
  await wait()
  assert.equal(store.state.staff['S-1'].runError, 'no workspace')
})

test('open() starts a chat for a staff member without giving them work', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 1e6 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Advisor', role: 'Advisor' }, 'user')
  const sid = await runner.open('S-1')
  assert.equal(sid, store.state.staff['S-1'].sessionId)
  assert.equal(controller.of('selectModel').length, 0, 'no model set: the harness default')
  assert.match(controller.of('prompt')[0].content[0].text, /You run the office/)
  assert.equal(await runner.open('S-1'), sid, 'reused, not recreated')
  assert.equal(controller.of('create').length, 1)
})

test('Models entries become dsh providers; agents and stopped local engines do not', () => {
  assert.deepEqual(parseRoute('openrouter/anthropic/claude-opus-5.5'), { provider: 'openrouter', model: 'anthropic/claude-opus-5.5' })
  assert.equal(parseRoute('nope'), null)
  const api = { kind: 'api', name: 'My DeepSeek', provider: 'deepseek', model: 'deepseek-v4-pro', apiKeyEnv: 'DEEPSEEK_API_KEY' }
  assert.equal(providerIdOf(api), 'tr-my-deepseek')
  assert.deepEqual(providerConfig(api), {
    displayName: 'Terrarium · My DeepSeek', api: 'openai-completions', baseURL: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' }],
  })
  const local = { name: 'qwen', engine: 'llama.cpp', context: 8192 }
  assert.equal(providerConfig(local), null, 'a local model only runs while its engine is up')
  assert.equal(providerConfig(local, 8080).baseURL, 'http://127.0.0.1:8080/v1')
  assert.equal(providerConfig({ kind: 'agent', name: 'cc', agent: 'claude-code' }), null)
  const { ops, ids } = providerOps([api, local], ['tr-old', 'tr-my-deepseek'], { qwen: 8080 })
  assert.deepEqual(ids, ['tr-my-deepseek', 'tr-qwen'])
  assert.deepEqual(ops.map(o => [o.op, o.path.join('.')]), [['set', 'providers.tr-my-deepseek'], ['set', 'providers.tr-qwen'], ['unset', 'providers.tr-old']])
})

test('intro tells non-advisors that work comes from the office', () => {
  const state = { roles: { Coder: { description: 'Writes code.' } } }
  const text = introPrompt(state, { id: 'S-3', name: 'Coder 2', role: 'Coder' })
  assert.match(text, /Writes code\./)
  assert.match(text, /Work comes from the office/)
  assert.match(text, /staffId S-3/)
})

test('a blank model means the harness default: the Advisor gets a session with no model switch', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Advisor', role: 'Advisor', model: '' }, 'user')
  store.append('message.added', { id: 'M-1', to: 'Advisor', text: 'hi' }, 'user')
  await wait()
  assert.equal(controller.of('create').length, 1)
  assert.equal(controller.of('selectModel').length, 0)
  assert.match(controller.of('prompt')[0].content[0].text, /Message M-1/)
})

test('a stopped office does not tell staff about a restart; Resume tells them it resumed', async (t) => {
  const store = office(t)
  const controller = fakeController()
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: 'p/m', sessionId: 'sess-1' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  store.append('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1')
  store.append('office.stop', {}, 'user')
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  runner.reconcile()
  await wait()
  assert.equal(controller.of('prompt').length, 0, 'nothing sent while stopped')
  store.append('office.resume', {}, 'user')
  await wait(60)
  assert.match(controller.of('prompt').map((p) => p.content[0].text).join('\n'), /The office resumed\. Continue T-1/)
})
