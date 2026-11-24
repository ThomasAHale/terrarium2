// End-to-end through the real host tools. The two packages that only exist inside dsh are
// swapped for tiny stubs with an in-process resolve hook.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const stub = code => 'data:text/javascript,' + encodeURIComponent(code)
const STUBS = {
  '@deepseek-ai/schemastery': stub('const c = new Proxy(function () {}, { get: () => c, apply: () => c }); export default { object: () => c, string: () => c, number: () => c }'),
  '@deepseek-ai/dsh-tools': stub('export const defineTool = t => { for (const [k, p] of Object.entries(t.parameters ?? {})) if ("required" in p && p.required !== true) throw new Error("parameters." + k + ".required must be true when present"); return t }'),
}
registerHooks({ resolve: (spec, ctx, next) => (STUBS[spec] ? { url: STUBS[spec], shortCircuit: true } : next(spec, ctx)) })
const host = await import('../lib/host.js')

// A cordis-like fake: services in `services`; inject() runs its callback only when they all exist.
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

async function boot(t, services = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'terrarium-host-'))
  const disposers = []
  const tools = {}
  const ctx = fakeCtx(disposers, tools, services)
  const { store } = await host.startOffice(ctx, { office: 'test', port: 0, dataDir: dir })
  t.after(async () => { for (const d of disposers.reverse()) await d(); rmSync(dir, { recursive: true, force: true }) })
  const hire = async (name, role) => /\((S-\d+)\)/.exec(await tools.terrarium_join({ name, role }))[1]
  return { tool: tools, store, hire }
}

test('agent-created tasks wait for sign-off and the user approves them in the inbox', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  assert.match(await tool.terrarium_create_task({ staffId: adv, title: 'Net retries' }), /T-1 \(proposed\)/)
  assert.match(await tool.terrarium_next_task({ staffId: coder }), /Nothing for you/)
  const item = Object.values(store.state.inbox).find(i => i.kind === 'signoff')
  store.append('inbox.answered', { id: item.id, answer: 'approve' }, 'user')
  assert.equal(store.state.tasks['T-1'].status, 'ready')
  assert.match(await tool.terrarium_next_task({ staffId: coder }), /TASK T-1: Net retries/)
})

test('full route: build, failed test goes back to the builder, pass, review; roles enforced', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  const other = await hire('Coder 2', 'Coder')
  const tester = await hire('Tester 1', 'Tester')
  store.append('office.set', { gate: 'off' }, 'user')
  await tool.terrarium_create_task({ staffId: adv, title: 'Net retries', requirements: 'no drops\ntests pass', scope: 'src/net/**' })
  await tool.terrarium_add_note({ staffId: adv, section: 'decisions', text: 'budget is tight this week', roles: 'Advisor' })

  const b = await tool.terrarium_next_task({ staffId: coder })
  assert.match(b, /- 0: \[ \] no drops/)
  assert.doesNotMatch(b, /budget is tight/, 'advisor-only note hidden from the coder')

  assert.match(await tool.terrarium_progress({ staffId: other, taskId: 'T-1', done: 'x' }), /not allowed/, 'only the assignee works a task')
  await tool.terrarium_progress({ staffId: coder, taskId: 'T-1', done: 'slot hold', left: 'tests', detail: 'long notes here' })
  await tool.terrarium_check({ staffId: coder, taskId: 'T-1', index: 0, done: 'true', evidence: 'manual rejoin x10' })
  await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-1', result: 'done', note: 'slot held on rejoin', report: 'Changed session.ts; kept retry count.' })

  assert.match(await tool.terrarium_next_task({ staffId: coder }), /Nothing for you/, 'a builder never takes its own test')
  assert.match(await tool.terrarium_next_task({ staffId: tester }), /TASK T-1/)
  await tool.terrarium_hand_off({ staffId: tester, taskId: 'T-1', result: 'failed', note: 'duplicate player on fast rejoin', report: 'rejoin twice within 1 s: two players spawn' })
  assert.equal(store.state.tasks['T-1'].assignee, coder, 'sent back to the same person')
  assert.equal(store.state.tasks['T-1'].attempts, 1)

  assert.match(await tool.terrarium_next_task({ staffId: coder }), /Where it stands: duplicate player on fast rejoin/)
  await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-1', result: 'done', note: 'dedupe on join' })
  await tool.terrarium_next_task({ staffId: tester })
  await tool.terrarium_hand_off({ staffId: tester, taskId: 'T-1', result: 'passed', note: 'all good' })
  await tool.terrarium_next_task({ staffId: adv })
  await tool.terrarium_hand_off({ staffId: adv, taskId: 'T-1', result: 'done', note: 'merged' })
  assert.equal(store.state.tasks['T-1'].status, 'done')

  const record = await tool.terrarium_read_long({ staffId: coder, taskId: 'T-1' })
  assert.match(record, /Changed session.ts; kept retry count./)
  assert.match(record, /long notes here/)
  assert.match(record, /manual rejoin x10/)
  assert.match(await tool.terrarium_read_long({ staffId: other, taskId: 'T-1' }), /not allowed/)
  assert.match(await tool.terrarium_read_long({ staffId: coder, taskId: 'T-1', outline: 'true' }), /handed off: failed/)
})

test('only managers may update tasks or set the goal', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  await tool.terrarium_create_task({ staffId: adv, title: 'x' })
  assert.match(await tool.terrarium_update_task({ staffId: coder, taskId: 'T-1', priority: 0 }), /not allowed/)
  assert.match(await tool.terrarium_set_goal({ staffId: coder, title: 'g', taskIds: 'T-1' }), /not allowed/)
  assert.match(await tool.terrarium_update_task({ staffId: adv, taskId: 'T-1', priority: 0 }), /updated: priority/)
  assert.match(await tool.terrarium_set_goal({ staffId: adv, title: 'Lobby v1', taskIds: 'T-1' }), /goal set/)
  assert.equal(store.state.goal.title, 'Lobby v1')
})

test('apply resolves to nothing, as cordis requires of an effect', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'terrarium-apply-'))
  const disposers = []
  const ctx = fakeCtx(disposers, {})
  const out = await host.apply(ctx, { office: 'a', port: 0, dataDir: dir })
  for (const d of disposers.reverse()) await d()
  rmSync(dir, { recursive: true, force: true })
  assert.ok(out === undefined || out === null || typeof out === 'function', 'cordis throws "Invalid effect" on anything else')
})

test('audit fixes: capacity, reportsTo is a staff id, escalation is not repeated', async (t) => {
  const { tool, store, hire } = await boot(t)
  const adv = await hire('Advisor', 'Advisor')
  const coder = await hire('Coder 1', 'Coder')
  assert.equal(store.state.staff[coder].reportsTo, adv)
  store.append('office.set', { gate: 'off' }, 'user')
  await tool.terrarium_create_task({ staffId: adv, title: 'a', scope: 'a/**' })
  await tool.terrarium_create_task({ staffId: adv, title: 'b', scope: 'b/**' })
  await tool.terrarium_next_task({ staffId: coder })
  assert.match(await tool.terrarium_next_task({ staffId: coder }), /already have T-1 in progress/)
  assert.equal(Object.values(store.state.tasks).filter(x => x.assignee === coder).length, 1)

  const { superviseActions } = host
  store.append('task.updated', { id: 'T-2', patch: { status: 'ready' } }, 'user')
  store.state.tasks['T-2'].attempts = 4
  const first = superviseActions(store.state, Date.now())
  for (const [type, data] of first) store.append(type, type === 'inbox.added' ? { ...data, id: store.nextId('I') } : data, 'system')
  assert.equal(first.filter(([type]) => type === 'inbox.added').length, 1)
  store.append('task.updated', { id: 'T-2', patch: { status: 'ready' } }, 'user')
  assert.equal(superviseActions(store.state, Date.now()).filter(([type]) => type === 'inbox.added').length, 0, 'the open question is not asked again')
})

test('setUserEnv: key on stdin, name in the child env, nothing secret on the command line', async () => {
  const { setUserEnv } = host
  const { EventEmitter } = await import('node:events')
  let seen
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = { end: (v) => { seen = { cmd, args, opts, stdin: v }; setImmediate(() => child.emit('close', 0)) } }
    return child
  }
  const env = {}
  assert.equal(await setUserEnv('DEEPSEEK_API_KEY', 'sk-abc', { spawn, platform: 'win32', env }), 'user')
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-abc', 'usable in this process right away')
  assert.equal(seen.stdin, 'sk-abc')
  assert.equal(seen.opts.env.TERRARIUM_ENV_NAME, 'DEEPSEEK_API_KEY')
  assert.ok(!seen.args.join(' ').includes('sk-abc') && !seen.args.join(' ').includes('DEEPSEEK_API_KEY'))
  await assert.rejects(setUserEnv('PATH', 'x', { spawn, platform: 'win32', env }), /_KEY or _TOKEN/)
  assert.equal(await setUserEnv('A_TOKEN', 't', { spawn, platform: 'linux', env }), 'process')
})

test('code tasks get a worktree; Done merges it into the project; a conflict goes back to the builder', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { writeFileSync, readFileSync, existsSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'terrarium-gitflow-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const repo = join(base, 'project')
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' })
  execFileSync('git', ['init', '-q', '-b', 'main', repo]); writeFileSync(join(repo, 'a.txt'), 'one\n'); g('add', '-A'); g('commit', '-qm', 'init')

  const { tool, store, hire } = await boot(t)
  store.append('office.set', { gate: 'off', projectDir: repo, worktreeRoot: join(base, 'tw') }, 'user')
  const adv = await hire('Advisor', 'Advisor'), coder = await hire('Coder 1', 'Coder'), tester = await hire('Tester 1', 'Tester')
  await tool.terrarium_create_task({ staffId: adv, title: 'Add b', role: 'Coder' })

  const b = await tool.terrarium_next_task({ staffId: coder })
  const wt = store.state.tasks['T-1'].worktree
  assert.ok(wt && b.includes(`Work in: ${wt}`) && b.includes('branch terrarium/T-1'), 'the brief names the worktree')
  writeFileSync(join(wt, 'b.txt'), 'new\n')
  await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-1', result: 'done', note: 'added b' })
  assert.ok((await tool.terrarium_next_task({ staffId: tester })).includes(`Work in: ${wt}`), 'the tester tests in the same worktree')
  await tool.terrarium_hand_off({ staffId: tester, taskId: 'T-1', result: 'passed', note: 'ok' })
  await tool.terrarium_next_task({ staffId: adv })
  await tool.terrarium_hand_off({ staffId: adv, taskId: 'T-1', result: 'done', note: 'ship it' })
  for (let i = 0; i < 50 && !store.state.tasks['T-1'].merged; i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(store.state.tasks['T-1'].merged, true)
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8').trim(), 'new', 'merged into the project')
  assert.ok(!existsSync(wt), 'worktree removed')

  // conflict: main changes the same line the task changed
  await tool.terrarium_create_task({ staffId: adv, title: 'Edit a', role: 'Coder' })
  await tool.terrarium_next_task({ staffId: coder })
  const wt2 = store.state.tasks['T-2'].worktree
  writeFileSync(join(wt2, 'a.txt'), 'theirs\n')
  writeFileSync(join(repo, 'a.txt'), 'mine\n'); g('commit', '-qam', 'main edit')
  await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-2', result: 'done', note: 'x' })
  await tool.terrarium_next_task({ staffId: tester }); await tool.terrarium_hand_off({ staffId: tester, taskId: 'T-2', result: 'passed', note: 'ok' })
  await tool.terrarium_next_task({ staffId: adv }); await tool.terrarium_hand_off({ staffId: adv, taskId: 'T-2', result: 'done', note: 'x' })
  for (let i = 0; i < 50 && store.state.tasks['T-2'].status === 'done'; i++) await new Promise(r => setTimeout(r, 100))
  const t2 = store.state.tasks['T-2']
  assert.equal(t2.status, 'ready')
  assert.equal(t2.assignee, coder, 'back to the builder')
  assert.match(t2.summary, /merge rebase failed: conflicts in: a\.txt/)
})

test('supervisor: 80% heads-up, 100% asks the user once, the daily cap asks once and blocks new work', async () => {
  const { superviseActions } = host
  const { initialState } = await import('../lib/store.js')
  const now = Date.UTC(2026, 10, 24, 12)
  const s = initialState()
  s.tasks['T-1'] = { id: 'T-1', title: 'x', status: 'in_progress', budgetMin: 10, spentMin: 0, startedAt: now - 9 * 60_000, assignee: 'S-1', attempts: 0 }
  assert.deepEqual(superviseActions(s, now).map(([k]) => k), ['warn'])
  s.tasks['T-1'].startedAt = now - 11 * 60_000
  const over = superviseActions(s, now)
  assert.deepEqual(over.map(([k]) => k), ['inbox.added', 'wrap_up', 'message.added'], 'the user and the Advisor are asked')
  s.inbox['I-1'] = { ...over[0][1], id: 'I-1' }
  assert.equal(superviseActions(s, now).length, 0, 'not asked twice')
  s.spend = { day: '2026-11-24', usd: 10 }
  const cap = superviseActions(s, now).filter(([k]) => k === 'inbox.added')
  assert.equal(cap.length, 1)
  assert.match(cap[0][1].text, /daily cap/)
  const { dailyCapReached } = await import('../lib/dispatcher.js')
  assert.ok(dailyCapReached(s, now))
})

test('a builder\'s changes outside the task scope fail the hand-off (diff check, any engine)', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'terrarium-scope-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const repo = join(base, 'project')
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' })
  execFileSync('git', ['init', '-q', '-b', 'main', repo]); writeFileSync(join(repo, 'a.txt'), 'x\n'); g('add', '-A'); g('commit', '-qm', 'init')
  const { tool, store, hire } = await boot(t)
  store.append('office.set', { gate: 'off', projectDir: repo, worktreeRoot: join(base, 'tw') }, 'user')
  const adv = await hire('Advisor', 'Advisor'), coder = await hire('Coder 1', 'Coder')
  await tool.terrarium_create_task({ staffId: adv, title: 'Net only', role: 'Coder', scope: 'src/net/**' })
  await tool.terrarium_next_task({ staffId: coder })
  const wt = store.state.tasks['T-1'].worktree
  mkdirSync(join(wt, 'src', 'net'), { recursive: true }); mkdirSync(join(wt, 'src', 'ui'), { recursive: true })
  writeFileSync(join(wt, 'src', 'net', 'ok.ts'), '1'); writeFileSync(join(wt, 'src', 'ui', 'sneaky.ts'), '2')
  await tool.terrarium_hand_off({ staffId: coder, taskId: 'T-1', result: 'done', note: 'did it' })
  for (let i = 0; i < 50 && store.state.tasks['T-1'].stage !== 0; i++) await new Promise((r) => setTimeout(r, 100))
  const t1 = store.state.tasks['T-1']
  assert.equal(t1.stage, 0)
  assert.equal(t1.assignee, coder)
  assert.match(t1.summary, /edited outside scope \(src\/net\/\*\*\): src\/ui\/sneaky\.ts/)
})
