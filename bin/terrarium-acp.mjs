#!/usr/bin/env node
// Talk to the Terrarium Advisor from any ACP editor (SPEC §7.4). This is a tiny ACP agent on stdio:
// each prompt is sent to the Advisor as a message from "user", and the Advisor's replies (messages
// it sends to "user") are streamed back. Configure your editor's agent command as:
//   node <path>/bin/terrarium-acp.mjs [--url http://127.0.0.1:47900] [--token <remote token>]
import { randomUUID } from 'node:crypto'
import { connect } from '../lib/sdk.js'

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
export function createBridge({ office = connect({ url: arg('--url'), token: arg('--token') }), write = (m) => process.stdout.write(JSON.stringify(m) + '\n'), pollMs = 2000, waitMs = 10 * 60_000 } = {}) {
  const cancelled = new Set()
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result })
  const fail = (id, message, code = -32000) => write({ jsonrpc: '2.0', id, error: { code, message } })

  async function prompt(id, params) {
    const sessionId = params.sessionId
    const text = (params.prompt ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('\n').trim()
    if (!text) return reply(id, { stopReason: 'end_turn' })
    let sent
    try { sent = await office.advisor.send(text) } catch (e) { return fail(id, e.message) }
    const since = sent.createdAt
    const seen = new Set()
    const until = Date.now() + waitMs
    // replies arrive as messages from the Advisor to "user"; stream each one, stop once it goes quiet
    let lastReply = 0
    while (Date.now() < until && !cancelled.has(sessionId)) {
      let state
      try { state = (await office.office.status()).state } catch (e) { return fail(id, e.message) }
      const advisors = new Set(Object.values(state.staff).filter((s) => s.role === 'Advisor').map((s) => s.id))
      for (const m of Object.values(state.messages ?? {})) {
        if (m.to !== 'user' || !advisors.has(m.from) || m.createdAt < since || seen.has(m.id)) continue
        seen.add(m.id)
        lastReply = Date.now()
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: m.text + '\n' } } } })
      }
      const advisorBusy = Object.values(state.staff).some((s) => advisors.has(s.id) && s.status === 'working')
      if (lastReply && !advisorBusy && Date.now() - lastReply > pollMs * 2) break
      await new Promise((r) => setTimeout(r, pollMs))
    }
    cancelled.delete(sessionId)
    reply(id, { stopReason: seen.size ? 'end_turn' : 'cancelled' })
  }

  return async function handle(msg) {
    if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [] })
    if (msg.method === 'session/new') return reply(msg.id, { sessionId: `terrarium-${randomUUID()}` })
    if (msg.method === 'session/prompt') return prompt(msg.id, msg.params ?? {})
    if (msg.method === 'session/cancel') { cancelled.add(msg.params?.sessionId); return }
    if (msg.id !== undefined) fail(msg.id, `method ${msg.method} not supported`, -32601)
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('terrarium-acp.mjs')) {
  const handle = createBridge()
  let buf = ''
  process.stdin.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try { handle(JSON.parse(line)) } catch (e) { process.stderr.write(`terrarium-acp: ${e.message}\n`) }
    }
  })
}
