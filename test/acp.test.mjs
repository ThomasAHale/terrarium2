import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCommand, runAcp } from '../lib/acp.js'

// A fake ACP agent. FAKE_LOAD=1 advertises loadSession; FAKE_KIND is the tool kind it asks permission for;
// FAKE_MODE=hang never answers the prompt, FAKE_MODE=die exits during initialize.
const AGENT = `
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const chunk = (text) => out({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
let how = 'new', mcp = '', waiting = null
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    if (process.env.FAKE_MODE === 'die') { console.error('boom'); process.exit(3) }
    out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: process.env.FAKE_LOAD === '1' } } })
  } else if (m.method === 'session/new') out({ id: m.id, result: { sessionId: 'new-1' } }), (mcp = JSON.stringify(m.params.mcpServers))
  else if (m.method === 'session/load') { how = 'load'; chunk('OLD HISTORY'); out({ id: m.id, result: {} }) }
  else if (m.method === 'session/prompt') {
    if (process.env.FAKE_MODE === 'hang') continue
    chunk('Hello ')
    waiting = m.id
    out({ id: 100, method: 'session/request_permission', params: { toolCall: { kind: process.env.FAKE_KIND || 'edit' }, options: [
      { optionId: 'rej', kind: 'reject_once', name: 'No' }, { optionId: 'yes', kind: 'allow_once', name: 'Yes' }] } })
    out({ id: 101, method: 'fs/read_text_file', params: {} })
  } else if (m.id === 100) { chunk('world ' + m.result.outcome.optionId + ' ' + how + ' ' + mcp) }
  else if (m.id === 101) { if (m.error?.code !== -32601) chunk(' BAD'); out({ id: waiting, result: { stopReason: 'end_turn' } }) }
}
`
let dir, command
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'acp-test-'))
  writeFileSync(join(dir, 'agent.mjs'), AGENT)
  command = `"${process.execPath}" "${join(dir, 'agent.mjs')}"`
})
after(() => rmSync(dir, { recursive: true, force: true }))
const withEnv = (env, fn) => { const old = { ...process.env }; Object.assign(process.env, env); return fn().finally(() => { for (const k of Object.keys(env)) k in old ? process.env[k] = old[k] : delete process.env[k] }) }

test('parseCommand splits and respects double quotes', () => {
  assert.deepEqual(parseCommand('grok agent stdio'), ['grok', 'agent', 'stdio'])
  assert.deepEqual(parseCommand('"C:\\Program Files\\x\\agent.exe" --acp'), ['C:\\Program Files\\x\\agent.exe', '--acp'])
  assert.deepEqual(parseCommand('  '), [])
})

test('assembles chunks, returns sessionId, write=true allows, answers unknown requests with -32601', async () => {
  const r = await runAcp({ command, cwd: dir, input: 'hi', write: true, mcpUrl: 'http://x/mcp' })
  assert.equal(r.code, 0)
  assert.equal(r.text, 'Hello world yes new [{"type":"http","name":"terrarium","url":"http://x/mcp","headers":[]}]')
  assert.equal(r.sessionId, 'new-1')
})

test('write=false rejects edits but allows reads', async () => {
  assert.match((await runAcp({ command, cwd: dir, input: 'hi' })).text, /world rej new \[\]$/)
  const r = await withEnv({ FAKE_KIND: 'read' }, () => runAcp({ command, cwd: dir, input: 'hi' }))
  assert.match(r.text, /world yes/)
})

test('resume uses session/load when advertised and ignores replayed history', async () => {
  const r = await withEnv({ FAKE_LOAD: '1' }, () => runAcp({ command, cwd: dir, input: 'hi', resume: 'old-9' }))
  assert.equal(r.sessionId, 'old-9')
  assert.match(r.text, /^Hello world rej load/)
  const n = await runAcp({ command, cwd: dir, input: 'hi', resume: 'old-9' }) // not advertised: new session
  assert.equal(n.sessionId, 'new-1')
})

test('timeout kills the agent', async () => {
  const t = Date.now()
  const r = await withEnv({ FAKE_MODE: 'hang' }, () => runAcp({ command, cwd: dir, input: 'hi', timeoutMs: 400 }))
  assert.equal(r.code, -1)
  assert.match(r.stderr, /timed out/)
  assert.ok(Date.now() - t < 5000)
})

test('agent exiting early gives code -1 with stderr; missing binary does not throw', async () => {
  const r = await withEnv({ FAKE_MODE: 'die' }, () => runAcp({ command, cwd: dir, input: 'hi' }))
  assert.equal(r.code, -1)
  assert.match(r.stderr, /boom/)
  const m = await runAcp({ command: 'no-such-acp-binary-xyz', cwd: dir, input: 'hi' })
  assert.equal(m.code, -1)
  assert.ok(m.stderr)
})
