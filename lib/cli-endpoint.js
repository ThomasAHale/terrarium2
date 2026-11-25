// Claude Code and Codex as OpenAI-compatible model endpoints (/v1/chat/completions, streamed), so DeepSeek
// Harness can use them like any API model: chats, the Advisor, native staff. Each request runs the CLI
// once with its own tools turned off; the conversation goes in as a transcript and the dsh tools the
// request offers are described in text, with tool calls coming back as a fenced JSON block.
import { spawn as nodeSpawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { cliEnv, parseCliOutput, resolveCli } from './agents.js'

export const CLI_PROVIDERS = { 'claude-code': 'Claude Code', codex: 'Codex' }

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((p) => (p.type === 'text' ? p.text : p.type === 'image_url' ? '[image omitted]' : '')).join('') : String(content ?? ''))

/** The request as { system, prompt }: system text, then the conversation as a transcript and the tool protocol. */
export function chatPrompt(body) {
  const system = [], turns = []
  for (const m of body.messages ?? []) {
    if (m.role === 'system' || m.role === 'developer') { system.push(textOf(m.content)); continue }
    if (m.role === 'user') turns.push(`### User\n${textOf(m.content)}`)
    else if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function?.name, arguments: safeJson(c.function?.arguments) }))
      turns.push(`### Assistant\n${textOf(m.content)}${calls.length ? `\n\`\`\`tool_calls\n${JSON.stringify(calls)}\n\`\`\`` : ''}`.trim())
    } else if (m.role === 'tool') turns.push(`### Tool result (${m.tool_call_id})\n${textOf(m.content)}`)
  }
  const tools = (body.tools ?? []).filter((t) => t.type === 'function').map((t) => t.function)
  const protocol = tools.length ? [
    '## Tools you can call',
    'You cannot run tools yourself. To call one or more, reply with ONLY this block and nothing after it:',
    '```tool_calls\n[{"name": "tool_name", "arguments": {...}}]\n```',
    'The results come back in the next turn. A "Tool result" in the conversation above is the answer to that call: use it, never call the same tool with the same arguments again. When you need no tool, just answer normally.',
    ...tools.map((t) => `- ${t.name}: ${String(t.description ?? '').slice(0, 600)}\n  parameters: ${JSON.stringify(t.parameters ?? {})}`),
  ].join('\n') : ''
  return {
    system: system.join('\n\n'),
    prompt: [turns.join('\n\n'), protocol, '### Assistant (your reply now)'].filter(Boolean).join('\n\n'),
  }
}
const safeJson = (s) => { try { return typeof s === 'string' ? JSON.parse(s) : s ?? {} } catch { return s } }

/** A CLI reply as { text, toolCalls }: the last ```tool_calls block becomes OpenAI tool calls. */
export function parseReply(text) {
  const blocks = [...String(text).matchAll(/```tool_calls\s*([\s\S]*?)```/g)]
  const last = blocks.at(-1)
  if (!last) return { text: String(text).trim(), toolCalls: [] }
  let calls
  try { calls = JSON.parse(last[1]) } catch { return { text: String(text).trim(), toolCalls: [] } }
  if (!Array.isArray(calls)) calls = [calls]
  return {
    text: String(text).slice(0, last.index).trim(),
    toolCalls: calls.filter((c) => c && c.name).map((c) => ({ id: `call_${randomUUID().slice(0, 12)}`, type: 'function',
      function: { name: String(c.name), arguments: JSON.stringify(c.arguments ?? {}) } })),
  }
}

/** Run one CLI turn with its own tools off. Resolves the reply text; rejects with the CLI's own error. */
export function runCliTurn(kind, model, { system, prompt }, { spawn = nodeSpawn, signal, timeoutMs = 10 * 60_000 } = {}) {
  const { cmd, args: pre } = resolveCli(kind)
  const tmp = mkdtempSync(join(tmpdir(), 'terrarium-llm-'))
  const last = join(tmp, 'last.txt')
  let args
  if (kind === 'claude-code') {
    writeFileSync(join(tmp, 'system.md'), system || 'You are a helpful assistant.')
    // --setting-sources "": none of the user's plugins, hooks or instructions leak into a model reply
    args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', '',
      '--system-prompt-file', join(tmp, 'system.md'), ...(model ? ['--model', model] : [])]
  } else {
    // Codex has no flag to drop its shell: a read-only sandbox in an empty folder, and the prompt says not to
    args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-C', tmp, '-o', last, ...(model ? ['-m', model] : []), '-']
    prompt = `${system ? `${system}\n\n` : ''}Answer from the conversation below only. Do not run commands or read files.\n\n${prompt}`
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...pre, ...args], { cwd: tmp, env: cliEnv(kind), windowsHide: true, signal })
    let out = '', err = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err = (err + c).slice(-4000) })
    child.on('error', (e) => { clearTimeout(timer); rmSync(tmp, { recursive: true, force: true }); reject(e) })
    child.on('close', () => {
      clearTimeout(timer)
      let lastMessage = ''
      try { lastMessage = readFileSync(last, 'utf8') } catch { /* claude has none */ }
      rmSync(tmp, { recursive: true, force: true })
      const o = parseCliOutput(kind, out, lastMessage)
      if (o.isError) reject(new Error(o.error || err.trim().slice(-400) || `${CLI_PROVIDERS[kind]} gave no answer`))
      else resolve(o.text)
    })
    child.stdin.end(prompt)
  })
}

/**
 * HTTP handler for /v1/models and /v1/chat/completions. Model ids are the CLI's model (or "default").
 * provider: which CLI this base path serves; run: (kind, model, prompt, signal) => reply text.
 */
export async function handleChat(req, res, { kind, body, models = [], run = (k, m, p, s) => runCliTurn(k, m, p, { signal: s }) }) {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'default' }, ...models].map((m) => ({ id: m.id, object: 'model', owned_by: kind })) }))
  }
  const id = `chatcmpl-${randomUUID()}`
  const model = body.model === 'default' ? '' : String(body.model ?? '')
  const ac = new AbortController()
  res.on('close', () => { if (!res.writableFinished) ac.abort() })
  const stream = body.stream === true
  if (stream) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const chunk = (delta, finish = null, extra = {}) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`)
  if (stream) chunk({ role: 'assistant', content: '' })
  // keep the connection alive while the CLI thinks (proxies and clients time out on silence)
  const beat = stream ? setInterval(() => res.write(': working\n\n'), 15_000) : null
  try {
    const prompt = chatPrompt(body)
    const reply = parseReply(await run(kind, model, prompt, ac.signal))
    const usage = { prompt_tokens: Math.ceil((prompt.system.length + prompt.prompt.length) / 4), completion_tokens: Math.ceil(reply.text.length / 4) + reply.toolCalls.length * 20 }
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
    const finish = reply.toolCalls.length ? 'tool_calls' : 'stop'
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ id, object: 'chat.completion', model: body.model, usage,
        choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: reply.text || null, ...(reply.toolCalls.length ? { tool_calls: reply.toolCalls } : {}) } }] }))
    }
    if (reply.text) chunk({ content: reply.text })
    reply.toolCalls.forEach((c, index) => chunk({ tool_calls: [{ index, ...c }] }))
    chunk({}, finish)
    if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, choices: [], usage })}\n\n`)
    res.end('data: [DONE]\n\n')
  } catch (e) {
    const error = { message: `${CLI_PROVIDERS[kind]}: ${e.message}`, type: 'server_error' }
    if (!stream) { res.writeHead(502, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error })) }
    res.end(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`)
  } finally { if (beat) clearInterval(beat) }
}
