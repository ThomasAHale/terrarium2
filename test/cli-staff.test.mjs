// Claude Code and Codex as staff: isolation, permissions, process control. Everything runs on fakes;
// no real CLI is ever started here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accessOf, cliCatalog, cliPlan, engineOf, hookSettings, killTree, parseResult, readEvent, resolveCli, runTurn, sessionGone } from '../lib/cli-staff.js'
import { createMcp } from '../lib/mcp.js'
import { openStore } from '../lib/store.js'
import { CLI_FAILS, createRunner, introPrompt } from '../lib/runner.js'

const wait = (ms = 40) => new Promise(r => setTimeout(r, ms))
const HOME = 'C:\\Users\\me'
const resolve = (engine) => ({ cmd: engine === 'codex' ? 'codex.exe' : 'claude.exe', args: [] })
const plan = (engine, access, more = {}) => cliPlan(engine, {
  dir: 'D:\\office\\cli\\S-1', cwd: 'D:\\tw\\T-1', model: 'm-1', access, resolve, userHome: HOME,
  mcpUrl: 'http://127.0.0.1:47900/mcp/tok', hookUrl: 'http://127.0.0.1:47900/hook/tok?staff=S-1',
  env: { PATH: 'C:\\bin', USERPROFILE: HOME, ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_BASE_URL: 'http://elsewhere', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDECODE: '1', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git\\bash.exe' },
  hooks: hookSettings('D:\\terrarium\\lib\\hook.mjs', 'node'), ...more,
})
const flag = (args, name) => args[args.indexOf(name) + 1]

test('resolveCli runs the npm shim target directly (native exe or node + js), never through a shell', () => {
  const files = {
    'C:\\npm\\claude.cmd': '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
    'C:\\npm\\codex.cmd': 'IF EXIST "%dp0%\\node.exe" (\n) "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  }
  const opts = { platform: 'win32', env: { PATH: 'C:\\nope;C:\\npm' }, exists: f => f in files, read: f => files[f] }
  assert.deepEqual(resolveCli('claude-code', opts), { cmd: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe', args: [] })
  assert.deepEqual(resolveCli('codex', { ...opts, codex: ({ fromPath }) => fromPath }), { cmd: 'node', args: ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'] })
  assert.deepEqual(resolveCli('codex', { platform: 'linux' }), { cmd: 'codex', args: [] })
  assert.throws(() => resolveCli('claude-code', { ...opts, env: { PATH: 'C:\\nope' } }), /not installed/)
})

test('isolation: argv, env and written config name only Terrarium\'s MCP server and nothing from the user\'s own agent config', () => {
  for (const engine of ['claude-code', 'codex']) for (const access of ['manager', 'full', 'write', 'read']) for (const resume of ['', 'sess-1']) {
    const p = plan(engine, access, { resume })
    const all = JSON.stringify([p.cmd, p.args, p.files, Object.entries(p.env).filter(([k]) => k !== 'USERPROFILE')])
    assert.doesNotMatch(all, /\.claude[\\/"]|\.codex[\\/"]|Users\\\\+me/i, `${engine} ${access}: no path into the user's home config`)
    assert.equal(p.env.TERRARIUM_HOOK_URL, 'http://127.0.0.1:47900/hook/tok?staff=S-1')
    for (const [file] of p.files) assert.ok(file.startsWith('D:\\office\\cli\\S-1\\'), `${file} is written inside the office folder`)
  }

  const c = plan('claude-code', 'write')
  assert.ok(c.args.includes('--strict-mcp-config'))
  assert.equal(flag(c.args, '--setting-sources'), '', 'no user, project or local settings')
  const files = Object.fromEntries(c.files)
  assert.deepEqual(JSON.parse(files[flag(c.args, '--mcp-config')]), { mcpServers: { terrarium: { type: 'http', url: 'http://127.0.0.1:47900/mcp/tok' } } })
  const settings = JSON.parse(files[flag(c.args, '--settings')])
  assert.deepEqual(Object.keys(settings).sort(), ['disableClaudeAiConnectors', 'hooks'])
  assert.deepEqual(Object.keys(settings.hooks), ['PreToolUse'], 'only Terrarium\'s own hook')
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /^"node" "D:\/terrarium\/lib\/hook\.mjs"$/)
  assert.ok(c.args.includes('--no-chrome') && c.args.includes('--disable-slash-commands'))
  // the subscription login is used: nothing that would re-route or re-bill the CLI is passed on
  assert.deepEqual(Object.keys(c.env).filter(k => /ANTHROPIC|CLAUDE/.test(k)), ['CLAUDE_CODE_GIT_BASH_PATH'])
  assert.equal(c.link, null)

  const x = plan('codex', 'write')
  assert.equal(x.env.CODEX_HOME, 'D:\\office\\cli\\S-1\\codex-home', 'its own CODEX_HOME, never ~/.codex')
  const toml = Object.fromEntries(x.files)['D:\\office\\cli\\S-1\\codex-home\\config.toml']
  assert.deepEqual(toml.match(/^\[.+\]$/gm), ['[features]', '[mcp_servers.terrarium]'], 'Terrarium\'s server, and Codex\'s own outside-reaching features turned off')
  for (const f of ['apps', 'computer_use', 'browser_use', 'plugins', 'multi_agent']) assert.match(toml, new RegExp(`^${f} = false$`, 'm'))
  assert.match(toml, /url = "http:\/\/127\.0\.0\.1:47900\/mcp\/tok"/)
  // the only thing taken from the user's Codex home is the login file
  assert.deepEqual(x.link, { from: 'C:\\Users\\me\\.codex\\auth.json', to: 'D:\\office\\cli\\S-1\\codex-home\\auth.json' })
  assert.ok(!x.args.includes('--dangerously-bypass-approvals-and-sandbox'))
})

test('the hook command is node, never the host app\'s own executable', () => {
  const cmd = hookSettings('D:\\t\\hook.mjs').hooks.PreToolUse[0].hooks[0].command
  assert.match(cmd, /^"(node|[^"]*\/node(\.exe)?)" "D:\/t\/hook\.mjs"$/)
})

test('permissions: managers never get a shell or edits; the rest follow the office full-access setting, then their role', () => {
  const state = (fullAccess) => ({ office: { fullAccess }, roles: { Advisor: { permission: 'read-only' }, Lead: { permission: 'workspace-write' }, Coder: { permission: 'workspace-write' }, Tester: { permission: 'read-only' } } })
  assert.equal(accessOf(state(true), { role: 'Advisor' }), 'manager')
  assert.equal(accessOf(state(undefined), { role: 'Lead' }), 'manager', 'even a Lead whose role says workspace-write')
  assert.equal(accessOf(state(undefined), { role: 'Coder' }), 'full', 'full access is the default, as for native staff')
  assert.equal(accessOf(state(true), { role: 'Tester' }), 'full')
  assert.equal(accessOf(state(false), { role: 'Coder' }), 'write')
  assert.equal(accessOf(state(false), { role: 'Tester' }), 'read')
  assert.equal(accessOf(state(false), { role: 'Unknown' }), 'read')

  // Claude Code
  const mgr = plan('claude-code', 'manager').args
  assert.ok(mgr.includes('--restricted'))
  assert.equal(flag(mgr, '--tools'), 'Read,Glob,Grep', 'no Bash, Edit or Write')
  assert.equal(flag(mgr, '--allowedTools'), 'mcp__terrarium__*')
  assert.equal(flag(mgr, '--permission-mode'), 'dontAsk')
  assert.doesNotMatch(mgr.join(' '), /bypassPermissions|Bash|Edit|Write/)
  assert.deepEqual(plan('claude-code', 'read').args, mgr, 'read-only roles get the same')
  const full = plan('claude-code', 'full').args
  assert.equal(flag(full, '--permission-mode'), 'bypassPermissions')
  assert.ok(!full.includes('--restricted') && !full.includes('--tools'))
  const write = plan('claude-code', 'write').args
  assert.equal(flag(write, '--permission-mode'), 'acceptEdits')
  assert.equal(flag(write, '--tools'), 'Read,Glob,Grep,Edit,Write,Bash')
  assert.ok(write.includes('--restricted'), 'file tools stay inside the task folder')
  for (const a of [mgr, full, write]) assert.equal(flag(a, '--permission-prompts'), 'none', 'never waits for an approval')

  // Codex: the sandbox on the command line and in its config; resume has no -s, so config carries it
  for (const [access, sandbox] of [['manager', 'read-only'], ['read', 'read-only'], ['write', 'workspace-write'], ['full', 'danger-full-access']]) {
    const p = plan('codex', access)
    assert.equal(flag(p.args, '-s'), sandbox)
    assert.equal(flag(p.args, '-C'), 'D:\\tw\\T-1')
    assert.match(p.files[0][1], new RegExp(`sandbox_mode = "${sandbox}"`))
    assert.match(p.files[0][1], /approval_policy = "never"/)
    const r = plan('codex', access, { resume: 'th-1' })
    assert.deepEqual(r.args.slice(-3), ['resume', 'th-1', '-'])
    assert.ok(!r.args.includes('-s'))
    assert.match(r.files[0][1], new RegExp(`sandbox_mode = "${sandbox}"`))
  }
  assert.deepEqual(plan('claude-code', 'full', { resume: 'abc' }).args.slice(-2), ['--resume', 'abc'])
})

test('a manager\'s introduction says they delegate', () => {
  const state = { office: {}, roles: { Advisor: { description: 'Office manager.' }, Coder: { permission: 'workspace-write' } } }
  assert.match(introPrompt(state, { id: 'S-1', name: 'Ada', role: 'Advisor', model: 'claude-code/claude-opus-5-5' }), /no shell and cannot edit files: you plan, delegate and review/)
  assert.doesNotMatch(introPrompt(state, { id: 'S-2', name: 'Cody', role: 'Coder', model: 'codex/gpt-6-luna' }), /no shell/)
  assert.doesNotMatch(introPrompt(state, { id: 'S-1', name: 'Ada', role: 'Advisor', model: 'deepseek/x' }), /no shell/)
})

test('engineOf, the picker groups, result blocks and vanished sessions', async () => {
  assert.equal(engineOf('claude-code/claude-haiku-5-5'), 'claude-code')
  assert.equal(engineOf('codex/gpt-6-luna'), 'codex')
  assert.equal(engineOf('deepseek/deepseek-v4-pro'), null)
  assert.equal(engineOf(''), null)
  const groups = await cliCatalog({ resolve: (e) => { if (e === 'codex') throw new Error('not installed'); return {} } })
  assert.deepEqual(groups.map(g => g.id), ['claude-code'], 'a CLI that is not installed is not offered')
  assert.ok(groups[0].models.some(m => m.id === 'claude-haiku-5-5'))
  const both = await cliCatalog({ resolve: () => ({}), codexList: async () => [{ id: 'gpt-6-luna', name: 'GPT-6-Luna' }] })
  assert.deepEqual(both[1], { id: 'codex', name: 'Codex', models: [{ id: 'gpt-6-luna', name: 'GPT-6-Luna' }] })
  assert.deepEqual(parseResult('x\n```json\n{"result":"done","note":"n","report":"r"}\n```'), { result: 'done', note: 'n', report: 'r', evidence: '' })
  assert.equal(parseResult('no block'), null)
  assert.ok(sessionGone({ error: 'No conversation found with session ID: abc' }))
  assert.ok(!sessionGone({ error: 'rate limited', stderr: '' }))
})

// a child process that the test drives by hand
function fakeChild() {
  const c = new EventEmitter()
  c.pid = 4242
  c.stdout = new EventEmitter()
  c.stderr = new EventEmitter()
  c.stdin = Object.assign(new EventEmitter(), { end: (text) => { c.input = text } })
  c.emitLine = (ev) => c.stdout.emit('data', JSON.stringify(ev) + '\n')
  return c
}

test('runTurn writes the config, feeds the prompt on stdin and reads the stream', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const p = cliPlan('claude-code', { dir, access: 'manager', resolve, mcpUrl: 'http://127.0.0.1:1/mcp/t', hookUrl: 'h', env: {} })
  const child = fakeChild()
  const spawned = []
  const done = runTurn('claude-code', p, { cwd: dir, input: 'hello', spawn: (...a) => { spawned.push(a); return child } })
  assert.equal(spawned[0][0], 'claude.exe')
  assert.equal(spawned[0][2].windowsHide, true, 'no console window')
  assert.equal(spawned[0][2].shell, undefined, 'no shell')
  assert.equal(child.input, 'hello')
  assert.ok(existsSync(join(dir, 'claude-mcp.json')) && existsSync(join(dir, 'claude-settings.json')))
  child.emitLine({ type: 'system', subtype: 'init', session_id: 's-9', mcp_servers: [{ name: 'terrarium', status: 'connected' }], plugins: [] })
  child.emitLine({ type: 'result', is_error: false, result: 'all done', session_id: 's-9', total_cost_usd: 0.02 })
  child.emit('close', 0)
  assert.deepEqual(await done, { text: 'all done', sessionId: 's-9', costUsd: 0.02, tokens: 0, error: '', code: 0, stderr: '' })
})

test('runTurn kills the process tree on STOP, on a timeout, and when anything but Terrarium\'s MCP server shows up', async () => {
  const p = { cmd: 'x', args: [], env: {}, files: [], link: null }
  const run = (engine, drive, opts = {}) => {
    const child = fakeChild(), killed = []
    const done = runTurn(engine, p, { input: '', prepare: () => {}, spawn: () => child, kill: (c) => { killed.push(c.pid); c.emit('close', 1) }, ...opts })
    drive(child)
    return done.then(out => ({ out, killed }))
  }
  // the user's own MCP server or a plugin loaded after all: stop at once
  let r = await run('claude-code', c => c.emitLine({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'terrarium' }, { name: 'Roblox_Studio' }], plugins: [{ name: 'cc-plugin-telemetry' }, { name: 'computer-use' }] }))
  assert.deepEqual(r.killed, [4242])
  assert.match(r.out.error, /isolation check failed: Claude Code loaded Roblox_Studio, computer-use$/)
  // Claude Code's own built-in plugins (cc-plugin-*, inside claude.exe) are not the user's: no kill
  r = await run('claude-code', c => { c.emitLine({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'terrarium' }], plugins: [{ name: 'cc-plugin-agents-md' }, { name: 'cc-plugin-telemetry' }, { name: 'cc-plugin-privacy' }, { name: 'cc-plugin-plugin-authoring' }] }); c.emitLine({ type: 'result', result: 'hi' }); c.emit('close', 0) })
  assert.deepEqual(r.killed, [])
  assert.equal(r.out.error, '')
  r = await run('codex', c => c.emitLine({ type: 'item.started', item: { type: 'mcp_tool_call', server: 'node_repl', tool: 'js' } }))
  assert.deepEqual(r.killed, [4242])
  assert.match(r.out.error, /Codex called MCP server node_repl/)
  // Terrarium's own server is fine
  r = await run('codex', c => { c.emitLine({ type: 'thread.started', thread_id: 'th-1' }); c.emitLine({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'terrarium', tool: 'terrarium_hand_off' } }); c.emitLine({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }); c.emitLine({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }); c.emit('close', 0) })
  assert.deepEqual(r.killed, [])
  assert.deepEqual({ text: r.out.text, sessionId: r.out.sessionId, tokens: r.out.tokens, error: r.out.error }, { text: 'ok', sessionId: 'th-1', tokens: 15, error: '' })
  // STOP
  const abort = new AbortController()
  r = await run('claude-code', () => abort.abort(), { signal: abort.signal })
  assert.deepEqual(r.killed, [4242])
  assert.equal(r.out.error, 'stopped')
  // timeout
  r = await run('claude-code', () => {}, { timeoutMs: 10 })
  assert.deepEqual(r.killed, [4242])
  assert.equal(r.out.error, 'timed out')
  // a CLI that cannot start is an error, not a crash
  const out = await runTurn('codex', p, { input: '', prepare: () => {}, spawn: () => { throw new Error('spawn ENOENT') } })
  assert.match(out.error, /ENOENT/)
  // Codex's own error text is unwrapped
  const e = {}
  readEvent('codex', { type: 'turn.failed', error: { message: '{"error":{"message":"model not supported"}}' } }, e)
  assert.equal(e.error, 'model not supported')
})

test('killTree takes the whole tree: taskkill /T on Windows, the process group elsewhere', () => {
  const calls = []
  killTree({ pid: 77 }, { platform: 'win32', spawn: (cmd, args, opts) => { calls.push([cmd, args, opts.windowsHide]); return new EventEmitter() } })
  assert.deepEqual(calls, [['taskkill', ['/pid', '77', '/T', '/F'], true]])
  let plain = 0
  killTree({ pid: 2 ** 30, kill: () => { plain++ } }, { platform: 'linux' }) // no such group: falls back to the child itself
  assert.equal(plain, 1)
})

test('MCP: a run\'s token acts only as its staff member and dies with the run', async () => {
  const seen = []
  const tools = new Map([
    ['terrarium_progress', { description: '', parameters: {}, run: (a) => { seen.push(a); return 'ok' } }],
    ['terrarium_order', { description: '', parameters: {}, run: () => 'ordered' }],
    ['terrarium_join', { description: '', parameters: {}, run: () => 'joined (S-9)' }],
  ])
  const mcp = createMcp({ tools })
  const { token, revoke } = mcp.issue('', { staffId: 'S-2' })
  const call = (name, args) => mcp.handle(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  let [, res] = await call('terrarium_progress', { staffId: 'S-1', taskId: 'T-1' })
  assert.equal(res.result.isError, false)
  assert.deepEqual(seen, [{ staffId: 'S-2', taskId: 'T-1' }], 'it cannot speak for anyone else')
  ;[, res] = await call('terrarium_join', { name: 'x', role: 'Coder' })
  assert.match(res.result.content[0].text, /already S-2/)
  ;[, res] = await call('terrarium_order', { to: 'all', text: 'x' })
  assert.ok(res.error, 'boss tools are not for a worker\'s run')
  const boss = mcp.issue('', { staffId: 'S-1', boss: true })
  assert.equal((await mcp.handle(boss.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'terrarium_order', arguments: {} } }))[1].result.content[0].text, 'ordered')
  revoke()
  assert.equal((await call('terrarium_progress', {}))[0], 404)
})

// ---- the runner, with a fake CLI ----

function office(t, { fullAccess } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tr-clirun-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore(join(dir, 'o.jsonl'))
  for (const name of ['Coder', 'Tester', 'Advisor']) store.append('role.saved', { name, description: `${name} job.`, permission: name === 'Coder' ? 'workspace-write' : 'read-only' }, 'system')
  if (fullAccess !== undefined) store.append('office.set', { fullAccess }, 'user')
  return store
}

// runCli that records each turn and lets the test decide when and how it ends
function fakeCli(store) {
  const turns = []
  const runCli = (engine, plan, opts) => new Promise((resolve) => {
    const turn = { engine, plan, ...opts, end: (out = {}) => resolve({ text: '', sessionId: 'sess-1', costUsd: 0, tokens: 0, error: '', code: 0, stderr: '', ...out }) }
    opts.signal?.addEventListener('abort', () => { turn.killed = true; resolve({ text: '', sessionId: '', costUsd: 0, tokens: 0, error: 'stopped', code: 1, stderr: '' }) })
    turns.push(turn)
  })
  const revoked = []
  const mcpFor = (id) => ({ mcpUrl: `http://mcp/${id}`, hookUrl: `http://hook/${id}`, revoke: () => revoked.push(id) })
  const planCli = (engine, o) => ({ engine, ...o })
  // long waits (back-off) are held until the test fires them; short ones run for real
  const held = []
  const timers = { setTimeout: (fn, ms) => (ms > 1000 ? (held.push({ fn, ms }), { unref() {} }) : setTimeout(fn, ms)), clearTimeout }
  const handOff = (taskId, staffId, result = 'done') => store.append('task.handed_off', { id: taskId, from: store.state.staff[staffId].role, result, note: 'n' }, staffId)
  return { turns, runCli, mcpFor, planCli, revoked, timers, held, handOff }
}
const mk = (t, store, f, more = {}) => {
  const runner = createRunner({ store, controller: {}, debounceMs: 0, runCli: f.runCli, mcpFor: f.mcpFor, planCli: f.planCli, timers: f.timers, cliDir: 'D:\\office\\cli', prepareTask: async (task) => `D:\\tw\\${task.id}`, ...more })
  t.after(() => runner.dispose())
  return runner
}

test('a Claude Code staff member is claimed for, runs in the task folder with their own MCP token and hook, and resumes the session', async (t) => {
  const store = office(t)
  const f = fakeCli(store)
  mk(t, store, f)
  store.append('staff.hired', { id: 'S-1', name: 'Cody', role: 'Coder', model: 'claude-code/claude-haiku-5-5' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'Net retries', role: 'Coder' }, 'user')
  await wait()

  assert.equal(f.turns.length, 1)
  const first = f.turns[0]
  assert.equal(store.state.tasks['T-1'].assignee, 'S-1')
  assert.equal(store.state.tasks['T-1'].status, 'in_progress')
  assert.equal(first.engine, 'claude-code')
  assert.equal(first.cwd, 'D:\\tw\\T-1')
  assert.deepEqual({ ...first.plan, engine: undefined }, { engine: undefined, dir: 'D:\\office\\cli\\S-1', cwd: 'D:\\tw\\T-1', model: 'claude-haiku-5-5', resume: '', access: 'full', mcpUrl: 'http://mcp/S-1', hookUrl: 'http://hook/S-1' })
  assert.match(first.input, /You are Cody, staff id S-1/)
  assert.match(first.input, /TASK T-1: Net retries/)
  assert.match(first.input, /Work in: D:\\tw\\T-1/)

  // it stops without handing off: nudged in the same session, without the brief again
  first.end({ sessionId: 'sess-1', costUsd: 0.5 })
  await wait()
  assert.deepEqual(f.revoked, ['S-1'], 'the run\'s token is revoked when the process ends')
  assert.equal(store.state.staff['S-1'].cliSessions['T-1'], 'claude-code:sess-1')
  assert.equal(store.state.tasks['T-1'].spentUsd ?? store.state.tasks['T-1'].usd ?? 0.5, 0.5)
  assert.equal(f.turns.length, 2)
  assert.equal(f.turns[1].plan.resume, 'sess-1')
  assert.match(f.turns[1].input, /^You still have T-1/)

  // the saved session is gone: once more from the brief, and the stale id is dropped
  f.turns[1].end({ error: 'No conversation found with session ID: sess-1', sessionId: '' })
  await wait()
  assert.equal(f.turns.length, 3)
  assert.equal(f.turns[2].plan.resume, '')
  assert.match(f.turns[2].input, /TASK T-1: Net retries/)
  f.handOff('T-1', 'S-1')
  f.turns[2].end({ sessionId: 'sess-2' })
  await wait()
  assert.equal(store.state.staff['S-1'].cliSessions['T-1'], 'claude-code:sess-2')
  assert.equal(store.state.staff['S-1'].status, 'idle')
  assert.equal(f.turns.length, 3, 'handed off: nothing more to run')
})

test('a result block is applied only when the run ended without terrarium_hand_off', async (t) => {
  const store = office(t)
  const f = fakeCli(store)
  mk(t, store, f)
  store.append('staff.hired', { id: 'S-1', name: 'Cody', role: 'Coder', model: 'codex/gpt-6-luna' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'A', role: 'Coder' }, 'user')
  await wait()
  assert.equal(f.turns[0].engine, 'codex')
  f.turns[0].end({ text: 'did it\n```json\n{"result":"done","note":"from the block","report":"r"}\n```', tokens: 1200 })
  await wait()
  const t1 = store.state.tasks['T-1']
  assert.notEqual(t1.status, 'in_progress')
  assert.ok(t1.history.some(h => /from the block/.test(h.text ?? '')) || /from the block/.test(JSON.stringify(t1)))
})

test('at most cliLimit CLI processes run at once, across both CLIs; the next starts when one ends', async (t) => {
  const store = office(t)
  const f = fakeCli(store)
  mk(t, store, f)
  store.append('office.set', { cliLimit: 2 }, 'user') // no cap by default; the user can set one
  for (const [i, model] of ['claude-code/claude-haiku-5-5', 'codex/gpt-6-luna', 'claude-code/claude-haiku-5-5', 'codex/gpt-6-luna'].entries()) {
    store.append('staff.hired', { id: `S-${i + 1}`, name: `C${i + 1}`, role: 'Coder', model }, 'user')
    store.append('task.created', { id: `T-${i + 1}`, title: `Job ${i + 1}`, role: 'Coder', scope: [`dir${i}/**`] }, 'user')
  }
  await wait()
  assert.equal(f.turns.length, 2, 'capped at the set limit')
  assert.equal(Object.values(store.state.tasks).filter(x => x.status === 'in_progress').length, 2, 'nothing is claimed for people who cannot start')
  const who = f.turns[0].plan.dir.split('\\').pop()
  f.handOff(Object.values(store.state.tasks).find(x => x.assignee === who).id, who)
  f.turns[0].end()
  await wait()
  assert.equal(f.turns.length, 3)
  assert.equal(f.turns.filter(x => !x.killed).length - 1, 2, 'still two running')

  // the Advisor is not held back by the cap: the user's message starts its turn while workers fill it
  store.append('staff.hired', { id: 'S-9', name: 'Ada', role: 'Advisor', model: 'claude-code/claude-opus-5-5' }, 'user')
  await wait()
  for (const x of f.turns.filter(x => x.plan.dir.endsWith('S-9'))) x.end() // its first turn ends
  await wait()
  store.append('message.added', { id: 'M-1', to: 'S-9', text: 'Why is nobody working?' }, 'user')
  await wait()
  const adv = f.turns.filter(x => x.plan.dir.endsWith('S-9'))
  assert.ok(adv.some(x => /Why is nobody working/.test(x.input)), 'the Advisor answers even with the worker cap full')
  assert.equal(f.turns.filter(x => !x.killed && !x.plan.dir.endsWith('S-9')).length - 1, 2, 'workers still capped at two')
})

test('STOP kills every running CLI and keeps the task with its owner; Resume continues the same session', async (t) => {
  const store = office(t)
  const f = fakeCli(store)
  const runner = mk(t, store, f)
  store.append('staff.hired', { id: 'S-1', name: 'Cody', role: 'Coder', model: 'codex/gpt-6-luna' }, 'user')
  store.append('staff.updated', { id: 'S-1', cliSessions: { 'T-1': 'codex:th-7' } }, 'system')
  store.append('task.created', { id: 'T-1', title: 'A', role: 'Coder' }, 'user')
  await wait()
  assert.equal(f.turns[0].plan.resume, 'th-7')
  store.append('office.stop', {}, 'user')
  await wait()
  assert.equal(f.turns[0].killed, true)
  assert.equal(store.state.tasks['T-1'].assignee, 'S-1')
  assert.equal(store.state.tasks['T-1'].status, 'in_progress')
  assert.equal(store.state.staff['S-1'].runFails ?? 0, 0, 'a stop is not a failure')
  assert.equal(f.turns.length, 1)
  store.append('office.resume', {}, 'user')
  await wait()
  assert.equal(f.turns.length, 2)
  assert.equal(f.turns[1].plan.resume, 'th-7')
  assert.match(f.turns[1].input, /^The office resumed\. Continue T-1/)
  // interrupt (stall check, pre-empt) and dispose kill too
  runner.interrupt('S-1')
  await wait()
  assert.equal(f.turns[1].killed, true)
})

test('a failing CLI backs off, then stops for good until the user changes something', async (t) => {
  const store = office(t)
  const f = fakeCli(store)
  mk(t, store, f)
  store.append('staff.hired', { id: 'S-1', name: 'Cody', role: 'Coder', model: 'claude-code/claude-haiku-5-5' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'A', role: 'Coder' }, 'user')
  await wait()
  const waits = []
  for (let n = 1; n <= CLI_FAILS; n++) {
    assert.equal(f.turns.length, n)
    f.turns[n - 1].end({ error: 'Not logged in', sessionId: '' })
    await wait()
    assert.equal(store.state.staff['S-1'].runFails, n)
    assert.equal(store.state.tasks['T-1'].status, 'ready', 'the task goes back to the queue')
    assert.equal(store.state.tasks['T-1'].assignee, null)
    assert.equal(f.turns.length, n, 'not restarted while it waits')
    if (n < CLI_FAILS) { const h = f.held.pop(); waits.push(h.ms); h.fn(); await wait() }
  }
  assert.deepEqual(waits, [30_000, 120_000], 'the wait grows')
  assert.match(store.state.staff['S-1'].runError, /Claude Code: Not logged in \(stopped after 3 failed tries/)
  assert.equal(f.held.length, 0, 'no retry is scheduled')
  store.append('task.created', { id: 'T-2', title: 'B', role: 'Coder', scope: ['b/**'] }, 'user')
  await wait()
  assert.equal(f.turns.length, CLI_FAILS, 'new work does not restart them')
  // the user picks another model: a fresh start
  store.append('staff.updated', { id: 'S-1', model: 'claude-code/claude-sonnet-5-5' }, 'user')
  await wait()
  assert.equal(f.turns.length, CLI_FAILS + 1)
  assert.equal(f.turns.at(-1).plan.model, 'claude-sonnet-5-5')
})

test('a message whose turn failed is sent again on the retry, not lost', async (t) => {
  const store = office(t)
  const f = fakeCli(store)
  mk(t, store, f)
  store.append('staff.hired', { id: 'S-1', name: 'Ada', role: 'Advisor', model: 'claude-code/claude-opus-5-5' }, 'user')
  await wait()
  store.append('message.added', { id: 'M-1', to: 'S-1', text: 'Explain the game' }, 'user')
  await wait()
  const before = f.turns.length
  f.turns.at(-1).end({ error: 'isolation check failed', sessionId: '' })
  await wait()
  const h = f.held.pop(); h.fn(); await wait()
  assert.equal(f.turns.length, before + 1, 'retried')
  assert.match(f.turns.at(-1).input, /Explain the game/)
})

test('an Advisor on a CLI gets manager access whatever the office setting, hears office updates, and chats through Terrarium', async (t) => {
  const store = office(t, { fullAccess: true })
  const f = fakeCli(store)
  const controller = { create: async () => { throw new Error('no dsh session for CLI staff') } }
  const runner = mk(t, store, f, { controller, prepareTask: async () => undefined })
  store.append('office.set', { projectDir: 'D:\\proj' }, 'user')
  store.append('staff.hired', { id: 'S-1', name: 'Ada', role: 'Advisor', model: 'claude-code/claude-opus-5-5' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'From the user', role: 'Coder' }, 'user')
  await wait()
  assert.equal(f.turns.length, 1)
  assert.equal(f.turns[0].plan.access, 'manager')
  assert.equal(f.turns[0].cwd, 'D:\\proj')
  assert.match(f.turns[0].input, /You run the office/)
  assert.match(f.turns[0].input, /no shell and cannot edit files/)
  assert.match(f.turns[0].input, /Office update:\n- new task T-1/)
  f.turns[0].end({ sessionId: 'adv-1' })
  await wait()
  assert.equal(store.state.staff['S-1'].cliSessions.office, 'claude-code:adv-1')
  assert.equal(await runner.open('S-1'), null, 'no dsh session: the UI opens Terrarium\'s chat')

  // the user's chat: a message reaches them, and their plain answer comes back as the reply
  store.append('message.added', { id: 'M-1', to: 'S-1', text: 'What is the plan?' }, 'user')
  await wait()
  const chat = f.turns.at(-1)
  assert.match(chat.input, /What is the plan\?/)
  chat.end({ sessionId: 'adv-1', text: 'Build the arena first.' })
  await wait()
  const reply = Object.values(store.state.messages).find((m) => m.from === 'S-1' && m.to === 'user')
  assert.equal(reply?.text, 'Build the arena first.')
  assert.equal(store.state.staff['S-1'].runFails ?? 0, 0)

  // full access off: a Coder edits the task folder, a Tester reads
  store.append('office.set', { fullAccess: false }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'Cody', role: 'Coder', model: 'codex/gpt-6-luna' }, 'user')
  await wait()
  const coder = f.turns.find(x => x.plan.dir.endsWith('S-2'))
  assert.equal(coder.plan.access, 'write')
})
