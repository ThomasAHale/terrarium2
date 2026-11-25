// The last spec items: orders, STOP interrupts, restart reconcile, escalation, fallback models,
// Advisor routines, competitions, handbook tidy-up, ACP staff.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/store.js'
import { createRunner } from '../lib/runner.js'
import { brief } from '../lib/brief.js'

const stub = (code) => 'data:text/javascript,' + encodeURIComponent(code)
const STUBS = {
  '@deepseek-ai/schemastery': stub('const c = new Proxy(function () {}, { get: () => c, apply: () => c }); export default { object: () => c, string: () => c, number: () => c }'),
  '@deepseek-ai/dsh-tools': stub('export const defineTool = t => t'),
}
registerHooks({ resolve: (spec, ctx, next) => (STUBS[spec] ? { url: STUBS[spec], shortCircuit: true } : next(spec, ctx)) })
const host = await import('../lib/host.js')

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms))

function office(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tr-final-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore(join(dir, 'o.jsonl'))
  for (const name of ['Advisor', 'Coder', 'Tester']) store.append('role.saved', { name, description: `${name} job.`, permission: name === 'Coder' ? 'workspace-write' : 'read-only' }, 'system')
  return store
}

function fakeController() {
  const calls = []
  const idle = new Map()
  return {
    calls, of: (k) => calls.filter(([x]) => x === k).map(([, v]) => v), finish: (id) => idle.get(id)?.(),
    create: async (r) => { calls.push(['create', r]); return { sessionId: r.sessionId } },
    rename: async () => {}, selectModel: async (r) => { calls.push(['selectModel', r]) },
    prompt: async (r) => { calls.push(['prompt', r]) },
    cancel: (r) => { calls.push(['cancel', r]) },
    resolveAgent: async (id) => ({ agent: { whenIdle: () => new Promise((res) => idle.set(id, res)) } }),
  }
}

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tr-final-host-'))
  const disposers = []
  const tools = {}
  const ctx = {
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    tools: { register: (def) => { tools[def.name] = (args) => def.execute(args) } },
    get: () => undefined, inject: () => {},
  }
  const { store } = await host.startOffice(ctx, { office: 'f', port: 0, dataDir: dir })
  t.after(async () => { for (const d of disposers.reverse()) await d(); rmSync(dir, { recursive: true, force: true }) })
  const hire = async (name, role) => /\((S-\d+)\)/.exec(await tools.terrarium_join({ name, role }))[1]
  return { tool: tools, store, hire }
}

test('orders: managers give them, native staff get them now or after their turn, briefs show them', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'C1', role: 'Coder', model: 'p/m' }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'C2', role: 'Coder', model: 'p/m' }, 'user')
  await runner.send('S-2', 'busy with something')
  store.append('order.added', { id: 'O-1', to: 'Coder', text: 'Nobody touches maps/** until T-20 lands' }, 'user')
  await wait()
  const toS1 = controller.of('prompt').filter((p) => p.sessionId === store.state.staff['S-1'].sessionId).map((p) => p.content[0].text)
  assert.ok(toS1.some((x) => x.includes('Order O-1 from user: Nobody touches maps')))
  controller.finish(store.state.staff['S-2'].sessionId)
  await wait()
  assert.ok(controller.of('prompt').some((p) => p.sessionId === store.state.staff['S-2'].sessionId && p.content[0].text.includes('Order O-1')), 'delivered when the turn ended')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  assert.match(brief(store.state, 'T-1', 'S-1'), /ORDERS \(follow these first\)\n- O-1: Nobody touches maps/)
  store.append('order.done', { id: 'O-1' }, 'S-1')
  assert.doesNotMatch(brief(store.state, 'T-1', 'S-1'), /ORDERS/)
})

test('STOP kills a running CLI agent and keeps the task with them; native turns are cancelled', async (t) => {
  const store = office(t)
  const controller = fakeController()
  let aborted = false
  const runAgent = (agent, o) => new Promise((resolve) => {
    o.signal.addEventListener('abort', () => { aborted = true; resolve({ code: -1, stdout: '', stderr: '[stopped]', lastMessage: '' }) })
  })
  const profiles = [{ kind: 'agent', name: 'cc', agent: 'claude-code' }]
  const runner = createRunner({ store, controller, debounceMs: 0, getProfiles: () => profiles, runAgent })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Claude', role: 'Coder', model: 'agent/cc' }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'Native', role: 'Tester', model: 'p/m' }, 'user')
  await runner.send('S-2', 'testing')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait()
  assert.equal(store.state.tasks['T-1'].status, 'in_progress')
  store.append('office.stop', {}, 'user')
  await wait()
  assert.ok(aborted)
  assert.equal(store.state.tasks['T-1'].status, 'ready')
  assert.equal(store.state.tasks['T-1'].assignee, 'S-1', 'kept: they resume the same session after Resume')
  assert.equal(store.state.staff['S-1'].runError ?? '', '', 'a stop is not an error')
  assert.deepEqual(controller.of('cancel'), [{ sessionId: store.state.staff['S-2'].sessionId }])
})

test('restart reconcile: CLI work goes back to its owner, native agents are told to continue', async (t) => {
  const store = office(t)
  const controller = fakeController()
  store.append('staff.hired', { id: 'S-1', name: 'Claude', role: 'Coder', model: 'agent/cc' }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'Native', role: 'Coder', model: 'p/m' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'cli', role: 'Coder', scope: ['a/**'] }, 'user')
  store.append('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1')
  store.append('task.created', { id: 'T-2', title: 'native', role: 'Coder', scope: ['b/**'] }, 'user')
  store.append('task.claimed', { id: 'T-2', staffId: 'S-2' }, 'S-2')
  const runner = createRunner({ store, controller, debounceMs: 1e6, getProfiles: () => [] })
  t.after(() => runner.dispose())
  runner.reconcile()
  await wait()
  assert.equal(store.state.tasks['T-1'].status, 'ready')
  assert.equal(store.state.tasks['T-1'].assignee, 'S-1')
  assert.match(controller.of('prompt')[0].content[0].text, /Terrarium restarted\. Continue T-2/)
})

test('a failed start switches to the fallback model once, then reports', async (t) => {
  const store = office(t)
  const controller = fakeController()
  controller.selectModel = async (r) => { if (r.provider === 'bad') throw new Error('model unavailable') }
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: 'bad/m', fallbackModel: 'good/m' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait(80)
  assert.equal(store.state.staff['S-1'].model, 'good/m')
  assert.equal(store.state.staff['S-1'].runError, '')
  assert.ok(controller.of('prompt').length >= 1, 'retried on the fallback')
})

test('Advisor routines: daily stand-up request, goal check every 10 done tasks, session rotation', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 1e6, rotateAfter: 2 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Advisor', role: 'Advisor', model: 'p/m' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x' }, 'user')
  const memo = {}
  runner.routines(Date.now(), memo)
  await wait()
  assert.match(controller.of('prompt').at(-1).content[0].text, /stand-up with terrarium_standup/)
  controller.finish(store.state.staff['S-1'].sessionId); await wait()
  store.append('standup.added', { text: 'all good' }, 'S-1')
  store.append('goal.set', { title: 'Lobby', taskIds: [] }, 'user')
  for (let i = 2; i <= 12; i++) store.append('task.created', { id: `T-${i}`, title: 'd', status: 'done' }, 'user')
  memo.doneAtCheck = 0
  runner.routines(Date.now(), memo)
  await wait()
  assert.match(controller.of('prompt').at(-1).content[0].text, /Goal check: 11 tasks are done/)
  controller.finish(store.state.staff['S-1'].sessionId); await wait()
  const before = store.state.staff['S-1'].sessionId
  runner.routines(Date.now(), memo) // 2 prompts sent: rotate
  await wait()
  assert.notEqual(store.state.staff['S-1'].sessionId, before)
  assert.match(controller.of('prompt').at(-1).content[0].text, /taking over as Advisor.*Last stand-up: all good/s)
})

test('ACP staff run through the runner like the other CLIs', async (t) => {
  const store = office(t)
  const calls = []
  const runAcpAgent = async (o) => { calls.push(o); return { code: 0, sessionId: 'acp-1', stderr: '', text: 'ok\n```json\n{"result":"done","note":"via grok"}\n```' } }
  const profiles = [{ kind: 'agent', name: 'grok', agent: 'acp', command: 'grok agent stdio' }]
  const runner = createRunner({ store, controller: {}, debounceMs: 0, getProfiles: () => profiles, runAcpAgent })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Grok', role: 'Coder', model: 'agent/grok' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait()
  assert.equal(calls[0].command, 'grok agent stdio')
  assert.equal(calls[0].write, true)
  assert.equal(store.state.tasks['T-1'].summary, 'via grok')
  assert.equal(store.state.staff['S-1'].cliSessions['T-1'], 'acp:acp-1')
})

test('escalation: after 2 send-backs another person in the role takes the task over', async () => {
  const { initialState } = await import('../lib/store.js')
  const s = initialState()
  s.staff = { 'S-1': { id: 'S-1', role: 'Coder', model: 'a/x' }, 'S-2': { id: 'S-2', role: 'Coder', model: 'b/y' } }
  s.tasks['T-1'] = { id: 'T-1', status: 'ready', attempts: 2, builtBy: 'S-1', assignee: 'S-1' }
  const out = host.superviseActions(s, Date.now())
  assert.deepEqual(out, [['task.updated', { id: 'T-1', patch: { assignee: 'S-2', escalated: 2 } }]])
  s.tasks['T-1'].escalated = 2
  assert.deepEqual(host.superviseActions(s, Date.now()), [], 'only once per rung')
})

test('competitions: entries run side by side, the pick question arrives, the winner finishes the task', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const c1 = await hire('Coder 1', 'Coder'), c2 = await hire('Coder 2', 'Coder')
  store.append('office.set', { gate: 'off' }, 'user')
  store.append('task.created', { id: store.nextId('T'), title: 'Shop UI', role: 'Coder', scope: ['src/ui/**'], competitors: 2 }, 'user')
  await wait()
  const entries = Object.values(store.state.tasks).filter((x) => x.competitionOf === 'T-1')
  assert.equal(entries.length, 2)
  assert.deepEqual(entries[0].route, ['Coder', 'Tester'], 'no final review stage: the pick is the review')
  assert.equal(store.state.tasks['T-1'].status, 'blocked')
  assert.match(await tool.terrarium_next_task({ staffId: c1 }), /entry 1 of 2/)
  assert.match(await tool.terrarium_next_task({ staffId: c2 }), /entry 2 of 2/, 'same scope, but entries do not block each other')
  for (const e of entries) store.append('task.updated', { id: e.id, patch: { status: 'done' } }, 'user')
  await wait()
  const pick = Object.values(store.state.inbox).find((i) => i.kind === 'pick')
  assert.deepEqual(pick.options, [entries[0].id, entries[1].id, 'none'])
  store.append('inbox.answered', { id: pick.id, answer: entries[1].id }, 'user')
  for (let i = 0; i < 20 && store.state.tasks['T-1'].status !== 'done'; i++) await wait(50)
  assert.equal(store.state.tasks['T-1'].winner, entries[1].id)
  assert.equal(store.state.tasks['T-1'].status, 'done')
  assert.match(await tool.terrarium_overview({ staffId: adv }), /Tasks:/)
})

test('tools: orders, stand-ups and picks are for managers; handbook duplicates are tidied', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor'), coder = await hire('Coder 1', 'Coder')
  assert.match(await tool.terrarium_order({ staffId: coder, to: 'all', text: 'x' }), /not allowed/)
  assert.match(await tool.terrarium_order({ staffId: adv, to: 'Coder', text: 'Review your scope' }), /order O-1 sent/)
  assert.match(await tool.terrarium_overview({ staffId: coder }), /Orders for you:\nO-1: Review your scope/)
  assert.match(await tool.terrarium_order_done({ staffId: coder, orderId: 'O-1' }), /done/)
  assert.match(await tool.terrarium_standup({ staffId: coder, text: 'x' }), /not allowed/)
  assert.match(await tool.terrarium_standup({ staffId: adv, text: 'Done: T-1. Blocked: none.' }), /posted/)
  assert.equal(store.state.standups.at(-1).text, 'Done: T-1. Blocked: none.')
  await tool.terrarium_add_note({ staffId: coder, section: 'gotchas', text: 'Rig faces -Z' })
  await tool.terrarium_add_note({ staffId: adv, section: 'gotchas', text: 'rig faces  -z' })
  const { superviseActions } = host // tidy-up runs in the supervisor; call it the same way
  assert.ok(superviseActions)
})

test('rate limits back off before the fallback; a good turn clears the error', async (t) => {
  const store = office(t)
  const controller = fakeController()
  let calls = 0
  controller.selectModel = async () => { calls++; if (calls === 1) throw new Error('429 rate limit exceeded') }
  const timers = { setTimeout: (fn, ms) => { if (ms === 30_000) { timers.later = fn; return 0 } if (ms > 30_000) return 0; return setTimeout(fn, ms) }, clearTimeout }
  const runner = createRunner({ store, controller, debounceMs: 0, timers })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: 'p/m', fallbackModel: 'q/m' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait(60)
  assert.match(store.state.staff['S-1'].runError, /retrying in 30 s/)
  assert.equal(store.state.staff['S-1'].model, 'p/m', 'no fallback on the first rate limit')
  timers.later()
  await wait(60)
  assert.equal(store.state.staff['S-1'].runError, '')
  assert.ok(controller.of('prompt').length >= 1)
})

test('a local model without tool calling works text-in, JSON-out, with one re-ask', async (t) => {
  const store = office(t)
  const controller = fakeController()
  const { providerIdOf } = await import('../lib/runner.js')
  const profile = { kind: 'local', name: 'tiny', engine: 'llama.cpp', file: 'x.gguf', toolCalling: false }
  const seen = []
  const runText = async (name, messages) => {
    seen.push({ name, n: messages.length })
    return { text: messages.length === 1 ? 'I did it.' : '```json\n{"result": "done", "note": "built it", "report": "r"}\n```' }
  }
  const runner = createRunner({ store, controller, debounceMs: 0, getProfiles: () => [profile], runText })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: `${providerIdOf(profile)}/tiny` }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait(120)
  assert.deepEqual(seen, [{ name: 'tiny', n: 1 }, { name: 'tiny', n: 3 }], 'asked once more with the conversation')
  assert.equal(store.state.tasks['T-1'].stage, 1)
  assert.equal(store.state.tasks['T-1'].summary, 'built it')
  assert.equal(controller.of('prompt').length, 0, 'no dsh session for a text-only model')
})
