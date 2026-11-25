import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCli, cliArgs, parseCliOutput, parseResult } from '../lib/agents.js'
import { openStore } from '../lib/store.js'
import { createRunner } from '../lib/runner.js'

const wait = (ms = 40) => new Promise(r => setTimeout(r, ms))

test('resolveCli runs the npm shim target directly (native exe or node + js), never through a shell', () => {
  const claudeShim = '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*'
  const codexShim = 'IF EXIST "%dp0%\\node.exe" (\n) "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'
  const files = { 'C:\\npm\\claude.cmd': claudeShim, 'C:\\npm\\codex.cmd': codexShim }
  const opts = { platform: 'win32', env: { PATH: 'C:\\nope;C:\\npm' }, exists: f => f in files, read: f => files[f] }
  assert.deepEqual(resolveCli('claude-code', opts), { cmd: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe', args: [] })
  // with no Codex app installed, the npm one on PATH is used (the picker gets it as fromPath)
  assert.deepEqual(resolveCli('codex', { ...opts, codex: ({ fromPath }) => fromPath }), { cmd: 'node', args: ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'] })
  assert.deepEqual(resolveCli('codex', { platform: 'linux' }), { cmd: 'codex', args: [] })
  assert.throws(() => resolveCli('claude-code', { ...opts, env: { PATH: 'C:\\nope' } }), /not found on PATH/)
})

test('cliArgs follow the role: write roles may edit, read-only roles plan / sandbox read-only; resume reuses the session', () => {
  assert.deepEqual(cliArgs('claude-code', { cwd: 'C:\\tw\\T-1', write: true, model: 'opus' }),
    ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--model', 'opus', '--add-dir', 'C:\\tw\\T-1'])
  assert.ok(cliArgs('claude-code', { write: false, resume: 'abc' }).join(' ').includes('--permission-mode plan --resume abc'))
  assert.deepEqual(cliArgs('codex', { cwd: 'D:\\p', write: false, lastMessageFile: 'o.txt' }),
    ['exec', '--json', '--skip-git-repo-check', '-o', 'o.txt', '-s', 'read-only', '-C', 'D:\\p', '-'])
  assert.deepEqual(cliArgs('codex', { resume: 't-1' }).slice(-3), ['resume', 't-1', '-'])
})

test('parseCliOutput reads Claude Code JSON and Codex JSONL', () => {
  const c = parseCliOutput('claude-code', JSON.stringify({ type: 'result', result: 'hi', session_id: 's-1', total_cost_usd: 0.12 }))
  assert.deepEqual(c, { text: 'hi', sessionId: 's-1', costUsd: 0.12, error: '', isError: false })
  const jsonl = [JSON.stringify({ type: 'thread.started', thread_id: 'th-9' }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done it' } })].join('\n')
  assert.deepEqual(parseCliOutput('codex', jsonl), { text: 'done it', sessionId: 'th-9', costUsd: 0, tokens: 0, error: '', isError: false })
  assert.equal(parseCliOutput('codex', jsonl, 'from -o file').text, 'from -o file')
})

test('parseResult takes the last valid result block', () => {
  const text = 'blah\n```json\n{"result":"nope"}\n```\nmore\n```json\n{"result":"done","note":"slot held","checked":[0,"1"],"report":"r"}\n```'
  assert.deepEqual(parseResult(text), { result: 'done', note: 'slot held', report: 'r', evidence: '', checked: [0, 1], question: '', options: [] })
  assert.equal(parseResult('no block here'), null)
  assert.equal(parseResult('{"result":"passed","note":"ok"}').result, 'passed')
})

function office(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tr-agents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore(join(dir, 'o.jsonl'))
  for (const name of ['Coder', 'Tester', 'Advisor']) store.append('role.saved', { name, description: `${name} job.`, permission: name === 'Coder' ? 'workspace-write' : 'read-only' }, 'system')
  return store
}
const profiles = [{ kind: 'agent', name: 'claude', agent: 'claude-code', model: 'opus' }]
const reply = (block, session = 'sess-1') => ({ code: 0, stderr: '', lastMessage: '', stdout: JSON.stringify({ result: `work\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\``, session_id: session }) })

test('a Claude Code staff member is claimed for, runs in the task folder, and its result is applied', async (t) => {
  const store = office(t)
  const runs = []
  const runAgent = async (agent, o) => { runs.push({ agent, cwd: o.cwd, input: o.input, args: o.args('') }); return reply({ result: 'done', note: 'slot held', report: 'Changed session.ts', checked: [0] }) }
  const runner = createRunner({ store, controller: {}, debounceMs: 0, getProfiles: () => profiles, prepareTask: async () => 'C:\\tw\\T-1', runAgent })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Claude', role: 'Coder', model: 'agent/claude' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'Net retries', role: 'Coder', requirements: [{ text: 'no drops' }, { text: 'tests' }] }, 'user')
  await wait()
  assert.equal(runs.length, 1)
  assert.equal(runs[0].cwd, 'C:\\tw\\T-1')
  assert.ok(runs[0].args.includes('bypassPermissions'), 'full access is the office default: no approval prompts')
  assert.match(runs[0].input, /TASK T-1: Net retries/)
  assert.match(runs[0].input, /fenced JSON block/)
  assert.doesNotMatch(runs[0].input, /terrarium_read_long/, 'the brief leaves out its tool section for CLI agents')
  const t1 = store.state.tasks['T-1']
  assert.equal(t1.requirements[0].done, true)
  assert.equal(t1.stage, 1, 'handed on to the Tester stage')
  assert.equal(t1.summary, 'slot held')
  assert.equal(store.state.staff['S-1'].cliSessions['T-1'], 'claude-code:sess-1')
  assert.equal(store.state.staff['S-1'].status, 'idle')
})

test('a missing result block is re-asked once in the same session; needs_user becomes an inbox question', async (t) => {
  const store = office(t)
  const runs = []
  const answers = [
    { code: 0, stderr: '', lastMessage: '', stdout: JSON.stringify({ result: 'I did stuff', session_id: 'sess-2' }) },
    reply({ result: 'needs_user', question: 'Buy the asset pack?', options: ['Buy', 'Model them'] }, 'sess-2'),
  ]
  const runAgent = async (agent, o) => { runs.push(o.args('')); return answers.shift() }
  const runner = createRunner({ store, controller: {}, debounceMs: 0, getProfiles: () => profiles, runAgent })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Claude', role: 'Coder', model: 'agent/claude' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait()
  assert.equal(runs.length, 2)
  assert.ok(runs[1].join(' ').includes('--resume sess-2'), 're-ask resumes the same session')
  assert.equal(store.state.tasks['T-1'].status, 'needs_user')
  const q = Object.values(store.state.inbox)[0]
  assert.equal(q.text, 'Buy the asset pack?')
  assert.deepEqual(q.options, ['Buy', 'Model them'])
})

test('a run that fails puts the task back and the error on the card, without retrying in a loop', async (t) => {
  const store = office(t)
  let runs = 0
  const runAgent = async () => { runs++; return { code: 1, stdout: '', stderr: 'not logged in', lastMessage: '' } }
  const runner = createRunner({ store, controller: {}, debounceMs: 0, getProfiles: () => profiles, runAgent })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Claude', role: 'Coder', model: 'agent/claude' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait(80)
  assert.equal(runs, 1)
  assert.match(store.state.staff['S-1'].runError, /not logged in/)
  assert.equal(store.state.tasks['T-1'].status, 'ready')
  assert.equal(store.state.tasks['T-1'].assignee, null)
  store.append('staff.updated', { id: 'S-1', runError: '' }, 'user') // the user's Retry
  await wait(80)
  assert.equal(runs, 2)
})

test('a send-back resumes the builder\'s own CLI session for that task', async (t) => {
  const store = office(t)
  const resumes = []
  let n = 0
  const runAgent = async (agent, o) => {
    const args = o.args('')
    const i = args.indexOf('--resume'); resumes.push(i >= 0 ? args[i + 1] : '')
    return reply(n++ === 0 ? { result: 'done', note: 'first try' } : { result: 'done', note: 'fixed' }, 'sess-T1')
  }
  const runner = createRunner({ store, controller: {}, debounceMs: 0, getProfiles: () => profiles, runAgent })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Claude', role: 'Coder', model: 'agent/claude' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'x', role: 'Coder' }, 'user')
  await wait()
  store.append('task.handed_off', { id: 'T-1', from: 'Tester', result: 'failed', note: 'dupes on rejoin' }, 'user')
  await wait()
  assert.deepEqual(resumes, ['', 'sess-T1'])
  assert.equal(store.state.tasks['T-1'].summary, 'fixed')
})

test('hook script: denies with exit 2 and the reason on stderr; allows with exit 0; no URL means no-op', async (t) => {
  const { createServer } = await import('node:http')
  const { spawnSync } = await import('node:child_process')
  const { HOOK_SCRIPT, hookSettings } = await import('../lib/agents.js')
  const srv = createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => {
      const ev = JSON.parse(b)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(ev.tool_input?.file_path === 'bad.ts' ? { decision: 'deny', reason: 'bad.ts is outside T-1' } : { decision: 'allow' }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const url = `http://127.0.0.1:${srv.address().port}/hook/x`
  const run = (file, env) => new Promise((resolve) => {
    import('node:child_process').then(({ spawn }) => {
      const c = spawn(process.execPath, [HOOK_SCRIPT], { env: { ...process.env, ...env } })
      let err = ''; c.stderr.on('data', (d) => { err += d })
      c.on('close', (code) => resolve({ code, err }))
      c.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file } }))
    })
  })
  assert.deepEqual(await run('bad.ts', { TERRARIUM_HOOK_URL: url }), { code: 2, err: 'bad.ts is outside T-1' })
  assert.equal((await run('ok.ts', { TERRARIUM_HOOK_URL: url })).code, 0)
  assert.equal((await run('bad.ts', { TERRARIUM_HOOK_URL: '' })).code, 0)
  const s = hookSettings()
  assert.equal(s.hooks.PreToolUse[0].matcher, 'Write|Edit|MultiEdit|NotebookEdit|apply_patch')
  assert.ok(!JSON.stringify(s).includes('127.0.0.1'), 'no URL or token in the settings file')
})

test('Codex: its real error and token use are read from the JSONL; the newest installed Codex is used', async () => {
  const { resolveCodex } = await import('../lib/agents.js')
  const fail = [JSON.stringify({ type: 'thread.started', thread_id: 't' }),
    JSON.stringify({ type: 'turn.failed', error: { message: JSON.stringify({ error: { message: "The 'gpt-6.2-sol' model is not supported" } }) } })].join('\n')
  assert.equal(parseCliOutput('codex', fail).error, "The 'gpt-6.2-sol' model is not supported")
  const ok = [JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } })].join('\n')
  assert.equal(parseCliOutput('codex', ok).tokens, 120)
  const pick = resolveCodex({
    env: { LOCALAPPDATA: 'C:\L' }, exists: () => true, list: () => ['b1', 'b2'],
    version: (cmd) => (cmd === 'node' ? 'codex-cli 0.157.1' : cmd.includes('b2') ? 'codex-cli 0.167.0-alpha.3' : 'codex-cli 0.150.0'),
    fromPath: { cmd: 'node', args: ['npm.js'] },
  })
  assert.ok(pick.cmd.endsWith(join('b2', 'codex.exe')), pick.cmd)
  assert.ok(cliArgs('codex', { resume: 'th-1', full: true }).join(' ').includes('sandbox_mode="danger-full-access" resume th-1'))
})

test('staff on agent/codex:<model> or agent/claude-code:default run that CLI with no Models-page entry', async (t) => {
  const store = office(t)
  const runs = []
  const codexDone = { code: 0, stderr: '', lastMessage: '```json\n{"result":"done","note":"ok","report":"r"}\n```', stdout: JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }) }
  const runAgent = async (agent, o) => { runs.push({ agent, args: o.args('last.txt') }); return agent === 'codex' ? codexDone : reply({ result: 'done', note: 'ok', report: 'r' }) }
  const runner = createRunner({ store, controller: {}, debounceMs: 0, getProfiles: () => [], prepareTask: async () => 'C:/tw/x', runAgent })
  t.after(() => runner.dispose())
  store.append('staff.hired', { id: 'S-1', name: 'Codex 1', role: 'Coder', model: 'agent/codex:gpt-6.2-sol' }, 'user')
  store.append('staff.hired', { id: 'S-2', name: 'Claude 1', role: 'Coder', model: 'agent/claude-code:default' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'a', role: 'Coder', route: ['Coder'] }, 'user')
  store.append('task.created', { id: 'T-2', title: 'b', role: 'Coder', route: ['Coder'] }, 'user')
  await wait(120)
  const codex = runs.find((r) => r.agent === 'codex'), claude = runs.find((r) => r.agent === 'claude-code')
  assert.ok(codex && codex.args.join(' ').includes('-m gpt-6.2-sol'), JSON.stringify(runs))
  assert.ok(claude && !claude.args.includes('--model'), 'default means Claude Code picks its own model')
  assert.deepEqual([store.state.tasks['T-1'].status, store.state.tasks['T-2'].status], ['done', 'done'])
})

test('Claude Code runs on the user login: an ANTHROPIC_API_KEY in the environment is left out (unless asked to keep it)', async () => {
  const { cliEnv } = await import('../lib/agents.js')
  assert.ok(!('ANTHROPIC_API_KEY' in cliEnv('claude-code', { ANTHROPIC_API_KEY: 'k', PATH: 'p' })))
  assert.equal(cliEnv('claude-code', { ANTHROPIC_API_KEY: 'k' , TERRARIUM_CLAUDE_USE_API_KEY: '1' }).ANTHROPIC_API_KEY, 'k')
  assert.equal(cliEnv('codex', { ANTHROPIC_API_KEY: 'k' }).ANTHROPIC_API_KEY, 'k')
})

test('unsticking: another CLI\'s session is not resumed, a vanished one restarts fresh, old errors retry, a new model clears them', async (t) => {
  const store = office(t)
  const runs = []
  const runAgent = async (agent, o) => {
    const args = o.args('')
    runs.push(args.join(' '))
    if (args.includes('--resume')) return { code: 1, stderr: '', lastMessage: '', stdout: JSON.stringify({ is_error: true, result: 'No conversation found with session ID: gone' }) }
    return reply({ result: 'done', note: 'ok', report: 'r' }, 'fresh-1')
  }
  const runner = createRunner({ store, controller: {}, debounceMs: 0, getProfiles: () => [], prepareTask: async () => 'C:/tw/x', runAgent })
  t.after(() => runner.dispose())
  // T-1 has a codex thread saved, T-2 a claude session that no longer exists
  store.append('staff.hired', { id: 'S-1', name: 'C', role: 'Coder', model: 'agent/claude-code:default', cliSessions: { 'T-1': 'codex:th-1', 'T-2': 'claude-code:gone' } }, 'user')
  store.append('task.created', { id: 'T-1', title: 'a', role: 'Coder', route: ['Coder'] }, 'user')
  await wait(120)
  assert.ok(!runs[0].includes('--resume'), 'a codex thread is never handed to claude')
  assert.equal(store.state.tasks['T-1'].status, 'done')
  store.append('task.created', { id: 'T-2', title: 'b', role: 'Coder', route: ['Coder'] }, 'user')
  await wait(150)
  assert.equal(store.state.tasks['T-2'].status, 'done', 'the missing session was dropped and the task ran fresh')
  assert.match(runs.join('\n'), /--resume gone/)
  // an error from long ago is retried; a model change clears an error at once
  store.append('staff.updated', { id: 'S-1', runError: 'old failure', runErrorAt: Date.now() - 11 * 60_000 }, 'system')
  store.append('task.created', { id: 'T-3', title: 'c', role: 'Coder', route: ['Coder'] }, 'user')
  await wait(120)
  assert.equal(store.state.tasks['T-3'].status, 'done')
  store.append('staff.updated', { id: 'S-1', runError: 'x', runErrorAt: Date.now() }, 'system')
  store.append('staff.updated', { id: 'S-1', model: 'agent/codex:gpt-6.2-sol' }, 'user')
  assert.equal(store.state.staff['S-1'].runError, '')
})
