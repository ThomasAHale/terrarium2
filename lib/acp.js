// Agent Client Protocol client (JSON-RPC 2.0, newline-delimited, over the agent's stdio): runs one task
// turn of an ACP agent (`grok agent stdio`, `gemini --experimental-acp`, ...) as a staff member.
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname, extname } from 'node:path'

/** Splits a command line into [bin, ...args]; double quotes group, backslashes stay literal (Windows paths). */
export function parseCommand(cmd) {
  return [...String(cmd ?? '').matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2])
}

// Windows: npm installs .cmd shims that Node cannot spawn without a shell; start the shim's real target (same idea as resolveCli in agents.js).
function resolveBin(bin, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32' || extname(bin)) return { cmd: bin, pre: [] }
  for (const dir of String(env.PATH ?? env.Path ?? '').split(';').filter(Boolean)) {
    const shim = join(dir, `${bin}.cmd`)
    if (!existsSync(shim)) continue
    const target = [...readFileSync(shim, 'utf8').matchAll(/"%dp0%\\([^"]+?\.(?:exe|js))"/gi)]
      .map((m) => join(dirname(shim), m[1])).find((p) => !/\\node\.exe$/i.test(p))
    if (target) return /\.js$/i.test(target) ? { cmd: 'node', pre: [target] } : { cmd: target, pre: [] }
  }
  return { cmd: bin, pre: [] }
}

// Read-only runs refuse tool calls that change things; everything else (read/search/fetch/think/other) is allowed.
const MUTATING = new Set(['edit', 'delete', 'move', 'execute'])

function pickOption(options = [], kind, write) {
  const allow = write || !MUTATING.has(kind)
  const want = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  for (const k of want) { const o = options.find((x) => x.kind === k); if (o) return { outcome: 'selected', optionId: o.optionId } }
  return { outcome: 'cancelled' }
}

/** Runs one ACP turn. Resolves { code, text, sessionId, stderr }; code is 0 on a finished prompt, -1 on any failure. */
export function runAcp({ command, cwd, input, resume = '', write = false, mcpUrl = '', timeoutMs = 30 * 60_000, spawn = nodeSpawn, resolve: resolveOpts, signal = null } = {}) {
  return new Promise((resolve) => {
    const [bin, ...args] = parseCommand(command)
    if (!bin) return resolve({ code: -1, text: '', sessionId: '', stderr: 'empty ACP command' })
    const { cmd, pre } = resolveBin(bin, resolveOpts)
    let stderr = '', text = '', sessionId = '', collecting = false, buf = '', nextId = 1, finished = false
    const pending = new Map()
    const child = spawn(cmd, [...pre, ...args], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const send = (m) => { try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`) } catch { /* agent gone: close handler reports it */ } }
    const rpc = (method, params) => new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); send({ id, method, params }) })
    const finish = (code) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      for (const p of pending.values()) p.rej(new Error('agent exited'))
      try { child.stdin.end() } catch { /* already closed */ }
      setTimeout(() => child.kill(), 1000).unref() // agents normally exit on stdin EOF; this is the backstop
      resolve({ code, text: text.trim(), sessionId, stderr })
    }
    const onMessage = (m) => {
      if (m.method && m.id !== undefined) { // a request from the agent
        if (m.method === 'session/request_permission') send({ id: m.id, result: { outcome: pickOption(m.params?.options, m.params?.toolCall?.kind, write) } })
        else send({ id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } })
      } else if (m.method) { // a notification; session/load replays history, which must not leak into the answer
        const u = m.params?.update
        if (m.method === 'session/update' && collecting && u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text
      } else if (pending.has(m.id)) {
        const p = pending.get(m.id)
        pending.delete(m.id)
        m.error ? p.rej(new Error(m.error.message ?? JSON.stringify(m.error))) : p.res(m.result)
      }
    }
    child.stdout.on('data', (c) => {
      buf += c
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        try { if (line) onMessage(JSON.parse(line)) } catch { /* non-JSON noise on stdout */ }
      }
    })
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-8000) })
    const timer = setTimeout(() => { stderr += '\n[timed out]'; child.kill(); finish(-1) }, timeoutMs)
    signal?.addEventListener('abort', () => { stderr += '\n[stopped]'; child.kill(); finish(-1) }, { once: true })
    child.on('error', (e) => { stderr += String(e.message); finish(-1) })
    child.on('close', (code) => { if (!finished) stderr += `\n[agent exited with code ${code} before the turn finished]`; finish(-1) })

    ;(async () => {
      const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
      const mcpServers = mcpUrl ? [{ type: 'http', name: 'terrarium', url: mcpUrl, headers: [] }] : []
      if (resume && init?.agentCapabilities?.loadSession) {
        try { await rpc('session/load', { sessionId: resume, cwd, mcpServers }); sessionId = resume } catch { /* session gone: start fresh */ }
      }
      if (!sessionId) sessionId = (await rpc('session/new', { cwd, mcpServers })).sessionId
      collecting = true
      await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: String(input ?? '') }] })
      finish(0)
    })().catch((e) => { if (!finished) stderr += `\n${e.message}`; finish(-1) })
  })
}
