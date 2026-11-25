import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { parseResult } from '../lib/agents.js'

test('parseResult takes the last valid result block', () => {
  const text = 'blah\n```json\n{"result":"nope"}\n```\nmore\n```json\n{"result":"done","note":"slot held","checked":[0,"1"],"report":"r"}\n```'
  assert.deepEqual(parseResult(text), { result: 'done', note: 'slot held', report: 'r', evidence: '', checked: [0, 1], question: '', options: [] })
  assert.equal(parseResult('no block here'), null)
  assert.equal(parseResult('{"result":"passed","note":"ok"}').result, 'passed')
})

// lib/hook.mjs is what your own Claude Code / Codex sessions joined over MCP run (hooks/README.md)
test('hook script: denies with exit 2 and the reason on stderr; allows with exit 0; no URL means no-op', async (t) => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  const HOOK_SCRIPT = fileURLToPath(new URL('../lib/hook.mjs', import.meta.url))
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
    const c = spawn(process.execPath, [HOOK_SCRIPT], { env: { ...process.env, ...env } })
    let err = ''; c.stderr.on('data', (d) => { err += d })
    c.on('close', (code) => resolve({ code, err }))
    c.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file } }))
  })
  assert.deepEqual(await run('bad.ts', { TERRARIUM_HOOK_URL: url }), { code: 2, err: 'bad.ts is outside T-1' })
  assert.equal((await run('ok.ts', { TERRARIUM_HOOK_URL: url })).code, 0)
  assert.equal((await run('bad.ts', { TERRARIUM_HOOK_URL: '' })).code, 0)
})
