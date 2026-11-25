// Terrarium as an MCP server (SPEC §7.4): the same terrarium_* tools the dsh agents get, served as
// MCP "Streamable HTTP" (JSON-RPC in a POST, JSON back) from the local API at /mcp/<token>.
// The office token is for outside sessions, which join first; the boss token is for trusted clients.
import { randomBytes } from 'node:crypto'

export const PROTOCOL = '2025-06-18'

// Boss tools (SPEC §7.4, §9) need the office's separate mcp-boss-token.
export const BOSS_TOOLS = new Set(['terrarium_create_task', 'terrarium_update_task', 'terrarium_order', 'terrarium_set_goal', 'terrarium_save_role',
'terrarium_edit_note', 'terrarium_answer', 'terrarium_hire', 'terrarium_update_staff', 'terrarium_let_go', 'terrarium_preempt', 'terrarium_pick_winner', 'terrarium_standup'])
const MANAGER_ROLES = new Set(['Advisor', 'Lead'])

/** JSON Schema for one tool from the dsh parameter spec ({ key: { type, required, description } }). */
export function inputSchema(parameters) {
  const properties = {}
  const required = []
  for (const [k, p] of Object.entries(parameters ?? {})) {
    properties[k] = { type: p.type === 'number' ? 'number' : 'string', ...(p.description ? { description: p.description } : {}) }
    if (p.required) required.push(k)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

/**
 * @param o.tools   Map name -> { description, parameters, run(args) } (the host's tool registry)
 * @param o.version server version string
 */
export function createMcp({ tools, version = '0.1.0' }) {
  const tokens = new Map() // token -> { boss, staffId, joined: Set of staff ids joined through it }
  // `staffId` binds a token to one staff member (a Claude Code / Codex run): every call acts as them
  const issue = (fixed = '', { boss = false, staffId = '' } = {}) => {
    const token = fixed || randomBytes(24).toString('base64url')
    tokens.set(token, { boss, staffId, joined: new Set() })
    return { token, revoke: () => tokens.delete(token) }
  }

  const visible = (who) => [...tools].filter(([name]) => who.boss || !BOSS_TOOLS.has(name))

  /** Handles one JSON-RPC message (or batch). Returns [status, payload | null]. */
  async function handle(token, body) {
    const who = tokens.get(token)
    if (!who) return [404, { error: 'unknown or expired MCP token' }]
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => one(who, m)))).filter(Boolean)
      return out.length ? [200, out] : [202, null]
    }
    const res = await one(who, body)
    return res ? [200, res] : [202, null]
  }

  async function one(who, msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'invalid request' } }
    }
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result })
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } })
    if (msg.id === undefined) return null // notifications (e.g. notifications/initialized) need no answer
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: msg.params?.protocolVersion || PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'terrarium', version },
          instructions: 'Terrarium office tools. Call terrarium_join first and pass the returned staffId to the other tools.',
        })
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({
          tools: visible(who).map(([name, t]) => ({ name, description: t.description, inputSchema: inputSchema(t.parameters) })),
        })
      case 'tools/call': {
        const name = msg.params?.name
        const t = tools.get(name)
        if (!t || (!who.boss && BOSS_TOOLS.has(name))) return fail(-32602, `unknown tool ${name}`)
        let args = msg.params?.arguments ?? {}
        if (who.staffId) {
          if (name === 'terrarium_join') return reply({ content: [{ type: 'text', text: `error: you are already ${who.staffId}` }], isError: true })
          args = { ...args, staffId: who.staffId }
        }
        // the office token acts only as people who joined through it, never as a manager
        if (!who.boss && !who.staffId) {
          if (name === 'terrarium_join' && MANAGER_ROLES.has(String(args.role))) return reply({ content: [{ type: 'text', text: 'error: managers join with the boss token' }], isError: true })
          if (name !== 'terrarium_join' && !who.joined.has(String(args.staffId))) return reply({ content: [{ type: 'text', text: 'error: call terrarium_join first and use the staffId it returns' }], isError: true })
        }
        let text
        try { text = String(await t.run(args)) } catch (e) { text = `error: ${e.message}` }
        if (name === 'terrarium_join') { const m = /\((S-\d+)\)/.exec(text); if (m) who.joined.add(m[1]) }
        return reply({ content: [{ type: 'text', text }], isError: text.startsWith('error:') })
      }
      default:
        return fail(-32601, `method ${msg.method} not supported`)
    }
  }

  return { handle, issue, tokens }
}
