// Round 2: one small test per feature (activity guard, native pre-execute, hand-off rules, pre-empt,
// scope allowance, escalation, competitions, store details, routes, flows, manager tools, model skip, runner caps).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const stub = code => 'data:text/javascript,' + encodeURIComponent(code)
const STUBS = {
  '@deepseek-ai/schemastery': stub('const c = new Proxy(function () {}, { get: () => c, apply: () => c }); export default { object: () => c, string: () => c, number: () => c }'),
  '@deepseek-ai/dsh-tools': stub('export const defineTool = t => t'),
}
registerHooks({ resolve: (spec, ctx, next) => (STUBS[spec] ? { url: STUBS[spec], shortCircuit: true } : next(spec, ctx)) })
const host = await import('../lib/host.js')
const git = await import('../lib/git.js')
const { openStore } = await import('../lib/store.js')
const { createRunner, MAX_NUDGES } = await import('../lib/runner.js')
const { pickNext, budgetUsed } = await import('../lib/dispatcher.js')
const { routeFor, canTake } = await import('../lib/rules.js')

const wait = (ms = 30) => new Promise(r => setTimeout(r, ms))
const until = async (fn, ms = 10_000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await wait(25) } }
const tmp = (t, prefix = 'tr-r2-') => { const d = mkdtempSync(join(tmpdir(), prefix)); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })); return d }
const freePort = () => new Promise(res => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) }) })

function fakeController() {
  const calls = [], idle = new Map()
  return {
    calls, of: k => calls.filter(([x]) => x === k).map(([, v]) => v), finish: id => idle.get(id)?.(),
    create: async r => { calls.push(['create', r]); return { sessionId: r.sessionId } },
    rename: async () => {}, selectModel: async r => { calls.push(['selectModel', r]) },
    prompt: async r => { calls.push(['prompt', r]) },
    cancel: r => { calls.push(['cancel', r]) },
    resolveAgent: async id => ({ agent: { whenIdle: () => new Promise(res => idle.set(id, res)) } }),
  }
}

async function boot(t, { withApi = false, services = {}, ctxExtra = {} } = {}) {
  const dir = tmp(t, 'tr-r2-host-')
  const disposers = [], tools = {}
  const ctx = {
    ...services, ...ctxExtra,
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    tools: { register: def => { tools[def.name] = args => def.execute(args) } },
    get: name => services[name],
    inject: (names, cb) => { if (names.every(n => services[n])) cb(ctx) },
  }
  const port = withApi ? await freePort() : 0
  const { store } = await host.startOffice(ctx, { office: 'r2', port, dataDir: dir })
  t.after(async () => { for (const d of disposers.reverse()) await d() })
  const hire = async (name, role) => /\((S-\d+)\)/.exec(await tools.terrarium_join({ name, role }))[1]
  const call = (method, path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-terrarium': '1', 'content-type': 'application/json', authorization: `Bearer ${readFileSync(join(dir, 'api-token'), 'utf8').trim()}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  if (withApi) await wait(100)
  store.append('office.set', { gate: 'off' }, 'user')
  return { tool: tools, store, hire, call, dir, port }
}
const mkTask = (store, id, extra = {}) => store.append('task.created', { id, title: id, role: 'Coder', ...extra }, 'user')

// 1
test('activity guard: worktree and scope denials, repeat nudge at 5, requeue at 8, office token + ?staff=', async (t) => {
  const controller = fakeController()
  const { store, hire, dir, port } = await boot(t, { withApi: true, services: { sessionController: controller } })
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  mkTask(store, 'T-1', { status: 'in_progress', assignee: coder, builtBy: coder, worktree: 'C:/wt/t1', scope: ['src/**'] })
  const token = readFileSync(join(dir, 'mcp-token'), 'utf8').trim()
  const hook = async (tool, input) => (await (await fetch(`http://127.0.0.1:${port}/hook/${token}?staff=${coder}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }) })).json())
  assert.equal((await hook('Write', { file_path: 'C:/other/a.js' })).decision, 'deny', 'outside the worktree')
  const out = await hook('Write', { file_path: 'C:/wt/t1/docs/a.md' })
  assert.equal(out.decision, 'deny'); assert.match(out.reason, /outside T-1's scope/)
  assert.equal((await hook('Write', { file_path: 'C:/wt/t1/src/a.js' })).decision, 'allow')
  for (let i = 0; i < 5; i++) await hook('Read', { file_path: 'x.txt' })
  await until(() => controller.of('prompt').some(p => /same arguments 5 times/.test(p.content[0].text)))
  for (let i = 0; i < 2; i++) assert.equal((await hook('Read', { file_path: 'x.txt' })).decision, 'allow')
  assert.equal((await hook('Read', { file_path: 'x.txt' })).decision, 'deny', '8th call stops')
  const task = store.state.tasks['T-1']
  assert.equal(task.status, 'ready'); assert.equal(task.assignee, null); assert.match(task.summary, /^Stalled/)
  const act = await (await fetch(`http://127.0.0.1:${port}/api/activity`, { headers: { authorization: `Bearer ${readFileSync(join(dir, 'api-token'), 'utf8').trim()}` } })).json()
  assert.ok(act.activity[coder].some(c => c.tool === 'Read'))
})

// 2
test('native pre-execute: a staff session writing outside scope is denied', async (t) => {
  let listener
  const { store, hire } = await boot(t, { ctxExtra: { on: (ev, fn) => { if (ev === 'tools/pre-execute') listener = fn; return () => {} } } })
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  store.append('staff.updated', { id: coder, sessionId: 'sess-1' }, 'system')
  mkTask(store, 'T-1', { status: 'in_progress', assignee: coder, builtBy: coder, worktree: 'C:/wt/t1', scope: ['src/**'] })
  const exec = (file, session = 'sess-1') => ({ name: 'Write', arguments: { file_path: file }, agent: { session: { id: session } } })
  const next = async () => 'next'
  assert.equal((await listener(exec('C:/wt/t1/docs/a.md'), next)).kind, 'deny')
  assert.equal(await listener(exec('C:/wt/t1/src/a.js'), next), 'next')
  assert.equal(await listener(exec('C:/wt/t1/docs/a.md', 'other-session'), next), 'next', 'not a staff session')
})

// 3
test('hand_off: note required, report required for failed, `to` assigns the next stage or refuses', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  const tester = await hire('Tester 1', 'Tester')
  mkTask(store, 'T-1')
  await tool.terrarium_next_task({ staffId: coder })
  assert.match(await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-1', result: 'done', note: ' ' }), /note is required/)
  assert.match(await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-1', result: 'failed', note: 'broke' }), /report is required for failed/)
  assert.match(await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-1', result: 'done', note: 'ok', to: adv }), /cannot take the Tester stage/)
  assert.equal(store.state.tasks['T-1'].assignee, null)
  mkTask(store, 'T-2')
  const coder2 = await hire('Coder 2', 'Coder')
  await tool.terrarium_next_task({ staffId: coder2 })
  await tool.terrarium_hand_off({ staffId: coder2, taskId: 'T-2', result: 'done', note: 'ok', to: tester })
  assert.equal(store.state.tasks['T-2'].assignee, tester)
  assert.equal(store.state.tasks['T-2'].status, 'ready')
})

// 4
test('preempt: a P2 task is paused for a P0; P0/P1 holders are refused', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const c1 = await hire('Coder 1', 'Coder'), c2 = await hire('Coder 2', 'Coder')
  mkTask(store, 'T-1', { priority: 2, scope: ['a/**'] })
  await tool.terrarium_next_task({ staffId: c1 })
  mkTask(store, 'T-2', { priority: 0, scope: ['b/**'] })
  assert.match(await tool.terrarium_preempt({ staffId: adv, who: c1, taskId: 'T-2' }), /paused T-1 and starts T-2/)
  assert.equal(store.state.tasks['T-1'].status, 'ready'); assert.equal(store.state.tasks['T-1'].assignee, null)
  assert.match(store.state.tasks['T-1'].summary, /^Paused for T-2/)
  assert.equal(store.state.tasks['T-2'].assignee, c1)
  mkTask(store, 'T-3', { priority: 1, scope: ['c/**'] })
  await tool.terrarium_next_task({ staffId: c2 })
  assert.equal(store.state.tasks['T-3'].assignee, c2)
  mkTask(store, 'T-4', { priority: 0, scope: ['d/**'] })
  assert.match(await tool.terrarium_preempt({ staffId: adv, who: c2, taskId: 'T-4' }), /P0\/P1 work/)
})

// 5
test('allow_scope frees a task blocked by an overlapping scope; a scope deadlock lets the waiting side go first', async (t) => {
  const { tool, store, hire } = await boot(t)
  await hire('Advisor', 'Advisor')
  const c1 = await hire('Coder 1', 'Coder'), c2 = await hire('Coder 2', 'Coder')
  mkTask(store, 'T-1', { status: 'in_progress', assignee: c1, builtBy: c1, scope: ['src/**'] })
  mkTask(store, 'T-2', { scope: ['src/a/**'] })
  assert.equal(pickNext(store.state, c2), null)
  await tool.terrarium_allow_scope({ staffId: c1, taskId: 'T-1', waiting: 'T-2' })
  assert.equal(pickNext(store.state, c2)?.id, 'T-2')
  // deadlock: in-progress T-3 depends on ready T-4, same scope
  store.append('task.updated', { id: 'T-2', patch: { status: 'cancelled' } }, 'user')
  mkTask(store, 'T-4', { scope: ['lib/**'], priority: 0 })
  mkTask(store, 'T-3', { status: 'in_progress', assignee: c1, builtBy: c1, scope: ['lib/**'], dependsOn: ['T-4'] })
  assert.equal(pickNext(store.state, c2)?.id, 'T-4')
})

// 6
test('third send-back blocks the task and tells the Advisor at once', async (t) => {
  const { tool, store, hire } = await boot(t)
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  const tester = await hire('Tester 1', 'Tester')
  mkTask(store, 'T-1', { status: 'in_progress', assignee: tester, builtBy: coder, stage: 1, attempts: 2 })
  await tool.terrarium_hand_off({ staffId: tester, taskId: 'T-1', result: 'failed', note: 'still broken', report: 'repro steps' })
  await until(() => store.state.tasks['T-1'].status === 'blocked')
  assert.match(store.state.tasks['T-1'].summary, /Failed 3 times/)
  assert.ok(Object.values(store.state.messages).some(m => m.to === 'Advisor' && m.text.includes('T-1')))
})

// 7
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()
test('competition: the winner merges, losers are cancelled and their worktree and branch removed', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const base = tmp(t, 'tr-r2-git-')
  const r = join(base, 'project'), root = join(base, 'tw')
  execFileSync('git', ['init', '-q', '-b', 'main', r]); g(r, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(r, 'a.txt'), 'one\n'); g(r, 'add', '-A'); g(r, 'commit', '-qm', 'init')
  store.append('office.set', { projectDir: r, worktreeRoot: root, checkCommand: '' }, 'user')
  mkTask(store, 'T-1', { competitors: 2 })
  const entries = Object.values(store.state.tasks).filter(x => x.competitionOf === 'T-1').map(x => x.id)
  assert.equal(entries.length, 2)
  const wts = {}
  for (const id of entries) {
    wts[id] = await git.startWorktree(r, id, { root })
    writeFileSync(join(wts[id].path, `${id}.txt`), 'x\n')
    store.append('task.updated', { id, patch: { worktree: wts[id].path, branch: wts[id].branch, status: 'done' } }, 'system')
  }
  const [win, lose] = entries
  await tool.terrarium_pick_winner({ staffId: adv, taskId: 'T-1', winner: win })
  await until(() => store.state.tasks[lose].worktree === null && store.state.tasks['T-1'].status === 'done')
  assert.equal(store.state.tasks[lose].status, 'cancelled')
  assert.ok(!existsSync(wts[lose].path), 'loser worktree removed')
  assert.equal(g(r, 'branch', '--list', git.branchOf(lose)), '', 'loser branch removed')
  assert.ok(existsSync(join(r, `${win}.txt`)), 'winner merged into main')
})

// 8
test('store: pause/unpause status, question waiting, comments, reopen resets stage, per-person spend, $ budget', async (t) => {
  const { store, hire, call } = await boot(t, { withApi: true })
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  store.append('staff.updated', { id: coder, paused: true }, 'user')
  assert.equal(store.state.staff[coder].status, 'off')
  store.append('staff.updated', { id: coder, paused: false }, 'user')
  assert.equal(store.state.staff[coder].status, 'idle')
  store.append('inbox.added', { id: 'I-1', kind: 'question', from: coder, taskId: null, text: 'q?', answer: null }, coder)
  assert.equal(store.state.staff[coder].status, 'waiting')
  store.append('inbox.answered', { id: 'I-1', answer: 'yes' }, 'user')
  assert.equal(store.state.staff[coder].status, 'idle')
  mkTask(store, 'T-1', { budgetUsd: 1 })
  store.append('task.commented', { id: 'T-1', text: 'look at this' }, 'user')
  assert.match(JSON.stringify(store.state.tasks['T-1'].history), /comment: look at this/)
  const res = await call('POST', '/api/tasks/T-1/comments', { text: 'via http' })
  assert.equal(res.status, 201)
  assert.match(JSON.stringify(store.state.tasks['T-1'].history), /comment: via http/)
  store.append('task.spend', { id: 'T-1', staffId: coder, usd: 1.5 }, 'system')
  assert.equal(store.state.staff[coder].spentUsd, 1.5)
  assert.equal(store.state.tasks['T-1'].spentUsd, 1.5)
  assert.ok(budgetUsed(store.state.tasks['T-1']) >= 1)
  // finish every stage, then reopen
  const t1 = store.state.tasks['T-1']
  for (let i = 0; i < t1.route.length; i++) store.append('task.handed_off', { id: 'T-1', from: 'x', result: 'done', note: 'n' }, 'user')
  assert.equal(store.state.tasks['T-1'].status, 'done')
  store.append('task.updated', { id: 'T-1', patch: { status: 'ready' } }, 'user')
  assert.equal(store.state.tasks['T-1'].stage, 0)
})

// 9
test('rules: routeFor follows flows and folds a trailing Reviewer; custom roles; canTake by kind', () => {
  assert.deepEqual(routeFor('Coder', host.FLOWS), ['Coder', 'Tester', 'Advisor'])
  assert.deepEqual(routeFor('Coder', [{ from: 'Coder', to: 'Tester', kind: 'handoff' }, { from: 'Tester', to: 'Researcher', kind: 'handoff' }]), ['Coder', 'Tester', 'Researcher', 'Advisor'])
  assert.deepEqual(routeFor('Coder', [{ from: 'Coder', to: 'Reviewer', kind: 'handoff' }]), ['Coder', 'Advisor'])
  assert.deepEqual(routeFor('QA', []), ['QA', 'Advisor'])
  const roles = { QA: { canTake: ['test'] }, Tester: { canTake: ['test'] }, Coder: { canTake: ['build'] } }
  const task = { route: ['Coder', 'Tester', 'Advisor'], stage: 1, builtBy: 'S-1' }
  assert.equal(canTake({ id: 'S-9', role: 'QA' }, task, roles), true)
  assert.equal(canTake({ id: 'S-8', role: 'Coder' }, task, roles), false)
})

// 10
test('API: a flow change orders the Advisor; a hire with no model takes the role model', async (t) => {
  const { store, call } = await boot(t, { withApi: true })
  store.append('role.saved', { name: 'Coder', description: '', model: 'p/role-model' }, 'user')
  assert.equal((await call('PUT', '/api/flows', { flows: [{ from: 'Coder', to: 'Researcher', kind: 'handoff', max: 3 }] })).status, 200)
  assert.ok(Object.values(store.state.orders).some(o => o.to === 'Advisor' && /Team layout.*Coder → Researcher/.test(o.text)))
  const res = await call('POST', '/api/staff', { name: 'New', role: 'Coder' })
  assert.equal(res.status, 201)
  assert.equal((await res.json()).staff.model, 'p/role-model')
})

// 11
test('manager tools: hire, update_staff, let_go, leave, edit_note; a Coder is refused', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  assert.match(await tool.terrarium_hire({ staffId: coder, name: 'X', role: 'Coder' }), /not allowed/)
  assert.match(await tool.terrarium_update_staff({ staffId: coder, who: adv, paused: 'true' }), /not allowed/)
  assert.match(await tool.terrarium_let_go({ staffId: coder, who: adv }), /not allowed/)
  assert.match(await tool.terrarium_edit_note({ staffId: coder, noteId: 'N-1', text: 'x' }), /not allowed/)
  const hired = await tool.terrarium_hire({ staffId: adv, name: 'Coder 2', role: 'Coder' })
  const id = /\((S-\d+)\)/.exec(hired)[1]
  assert.equal(store.state.staff[id].reportsTo, adv)
  assert.match(await tool.terrarium_update_staff({ staffId: adv, who: id, paused: 'true', capacity: 2 }), /capacity, paused/)
  assert.equal(store.state.staff[id].paused, true); assert.equal(store.state.staff[id].capacity, 2)
  assert.match(await tool.terrarium_update_staff({ staffId: adv, who: id }), /nothing to change/)
  await tool.terrarium_add_note({ staffId: adv, section: 'gotchas', text: 'old' })
  await tool.terrarium_edit_note({ staffId: adv, noteId: store.state.notes[0].id, text: 'new' })
  assert.equal(store.state.notes[0].text, 'new')
  await tool.terrarium_edit_note({ staffId: adv, noteId: store.state.notes[0].id })
  assert.equal(store.state.notes.length, 0)
  mkTask(store, 'T-1')
  await tool.terrarium_next_task({ staffId: coder })
  await tool.terrarium_leave({ staffId: coder })
  assert.equal(store.state.staff[coder].status, 'off'); assert.equal(store.state.tasks['T-1'].status, 'ready')
  assert.match(await tool.terrarium_let_go({ staffId: adv, who: id }), /let go/)
  assert.equal(store.state.staff[id], undefined)
})

// 12
test("dispatcher: a Tester on the builder's model skips a test stage while a Tester on another model exists", async (t) => {
  const { store, hire } = await boot(t)
  await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder'), t1 = await hire('Tester 1', 'Tester')
  store.append('staff.updated', { id: coder, model: 'a/m' }, 'user'); store.append('staff.updated', { id: t1, model: 'a/m' }, 'user')
  mkTask(store, 'T-1', { stage: 1, builtBy: coder })
  assert.equal(pickNext(store.state, t1)?.id, 'T-1', 'alone, same model is fine')
  const t2 = await hire('Tester 2', 'Tester')
  store.append('staff.updated', { id: t2, model: 'b/m' }, 'user')
  assert.equal(pickNext(store.state, t1), null)
  assert.equal(pickNext(store.state, t2)?.id, 'T-1')
})

// 13
test('runner: a blank model works for a Coder; wake-ups for one task are capped', async (t) => {
  const dir = tmp(t)
  const store = openStore(join(dir, 'o.jsonl'))
  for (const name of ['Advisor', 'Coder']) store.append('role.saved', { name, description: name }, 'system')
  const controller = fakeController()
  const runner = createRunner({ store, controller, debounceMs: 0 })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Coder 1', role: 'Coder', model: '' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait()
  assert.equal(controller.of('create').length, 1)
  assert.equal(controller.of('selectModel').length, 0)
  const sid = store.state.staff['S-1'].sessionId
  for (let i = 0; i < 6; i++) { controller.finish(sid); await wait() }
  const wakes = controller.of('prompt').filter(p => /Work is waiting for you \(T-1/.test(p.content[0].text))
  assert.equal(wakes.length, MAX_NUDGES + 1)
})

test('handbook API: add, edit (a new line in place of the old), delete; bad sections refused', async (t) => {
  const { store, call } = await boot(t, { withApi: true })
  let r = await call('POST', '/api/notes', { section: 'gotchas', text: 'Run npm ci, not install', roles: ['Coder'] })
  assert.equal(r.status, 201)
  const id = (await r.json()).note.id
  r = await call('PATCH', `/api/notes/${id}`, { text: 'Run npm ci' })
  const edited = (await r.json()).note
  assert.deepEqual([edited.section, edited.text, edited.roles], ['gotchas', 'Run npm ci', ['Coder']])
  assert.ok(!store.state.notes.some((n) => n.id === id))
  assert.equal((await call('DELETE', `/api/notes/${edited.id}`)).status, 200)
  assert.equal((await call('POST', '/api/notes', { section: 'misc', text: 'x' })).status, 400)
})

test('inbox to the Advisor: it hears about new items, answers with terrarium_answer, never its own', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor'), coder = await hire('Coder 1', 'Coder')
  store.append('office.set', { inboxTo: 'advisor' }, 'user')
  await tool.terrarium_ask({ staffId: coder, text: 'Use sqlite or postgres?', options: 'sqlite,postgres' })
  const item = Object.values(store.state.inbox).at(-1)
  assert.match(Object.values(store.state.messages).at(-1).text, new RegExp(`Inbox ${item.id} .*sqlite / postgres`))
  assert.match(await tool.terrarium_answer({ staffId: adv, itemId: item.id, answer: 'sqlite' }), /answered/)
  assert.equal(store.state.inbox[item.id].answer, 'sqlite')
  await tool.terrarium_ask({ staffId: adv, text: 'Spend $20 on assets?' })
  const own = Object.values(store.state.inbox).at(-1)
  assert.ok(!Object.values(store.state.messages).some((m) => m.text.includes(own.id)), 'the Advisor is not told about its own question')
  assert.match(await tool.terrarium_answer({ staffId: adv, itemId: own.id, answer: 'yes' }), /cannot answer your own/)
  assert.match(await tool.terrarium_answer({ staffId: coder, itemId: own.id, answer: 'yes' }), /not allowed/)
})

test('the Advisor digest says when someone cannot run (not when a provider is retrying)', async () => {
  const { digestLine } = await import('../lib/runner.js')
  const state = { staff: { 'S-1': { name: 'Coder 1' } }, tasks: {}, inbox: {} }
  assert.match(digestLine(state, { type: 'staff.updated', data: { id: 'S-1', runError: 'model not found: x' } }), /Coder 1 cannot run: model not found/)
  assert.equal(digestLine(state, { type: 'staff.updated', data: { id: 'S-1', runError: 'provider trouble, retrying in 30 s' } }), null)
  assert.equal(digestLine(state, { type: 'staff.updated', data: { id: 'S-1', status: 'idle' } }), null)
})


test('each terrarium gets a workspace folder in the default workspace, registered with dsh', async (t) => {
  const docs = tmp(t, 'tr-docs-')
  const created = []
  const registry = {
    requireState: () => ({ defaultWorkspaceId: 'w1' }),
    get: (id) => (id === 'w1' ? { path: docs } : undefined),
    resolveByPath: async () => undefined,
    create: async (path, title) => { created.push([path, title]) },
  }
  const { store } = await boot(t, { services: { workspaceRegistry: registry } })
  await wait(50)
  assert.equal(store.state.office.projectDir, join(docs, 'Terrarium', 'r2'))
  assert.ok(existsSync(join(docs, 'Terrarium', 'r2')))
  assert.deepEqual(created, [[join(docs, 'Terrarium', 'r2'), 'Terrarium · r2']])
})

test('answer options: commas inside brackets or quotes stay in one option', () => {
  assert.deepEqual(host.parseList('Parody names, Keep everything as in my brief (real names, Kies, Mateo, Joe traitor), Let me answer each one'),
    ['Parody names', 'Keep everything as in my brief (real names, Kies, Mateo, Joe traitor)', 'Let me answer each one'])
  assert.deepEqual(host.parseList('a, "b, c", d'), ['a', '"b, c"', 'd'])
  assert.deepEqual(host.parseList('["x, y", "z"]'), ['x, y', 'z'])
  assert.deepEqual(host.parseList('one\ntwo, three', '\n'), ['one', 'two, three'])
})

test('staff sessions are attached to the office workspace (dsh lists only attached sessions)', async (t) => {
  const docs = tmp(t, 'tr-ws-')
  const attached = []
  const ws = { path: join(docs, 'Terrarium', 'r2'), sessionIds: [], attachSession: async (id) => { attached.push(id) } }
  const registry = { requireState: () => ({ defaultWorkspaceId: 'w1' }), get: () => ({ path: docs }), resolveByPath: async (p) => (p === ws.path ? ws : undefined), create: async () => {} }
  const { store } = await boot(t, { services: { workspaceRegistry: registry } })
  await wait(50)
  store.append('staff.hired', { id: 'S-1', name: 'A', role: 'Coder' }, 'user')
  store.append('staff.updated', { id: 'S-1', sessionId: 'session-1' }, 'system')
  store.append('staff.updated', { id: 'S-1', deskSessionId: 'session-2' }, 'system')
  await wait(50)
  assert.deepEqual(attached, ['session-1', 'session-2'])
})
