// MCP config import (SPEC §2.2, Grok Build's "MCP config import"): on an office's first run, the MCP
// servers the user already set up for Claude Code and Codex are offered in the Inbox; on "Import" they
// are added to dsh's MCP manager so native staff get the same tools. Secret-looking env values are not
// copied: they become ${credential:NAME} references that dsh resolves from its credentials provider.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SECRET = /(KEY|TOKEN|SECRET|PASSWORD|PAT)$/i
const read = (file) => { try { return readFileSync(file, 'utf8') } catch { return null } }

/** dsh MCP manager entry for one server, or null when it is not a stdio or HTTP server. */
export function toEntry(s) {
  const env = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, SECRET.test(k) ? `\${credential:${k}}` : String(v)]))
  if (s.url) return { transport: 'streamable-http', url: String(s.url), headers: {}, enabled: true }
  if (s.command) return { transport: 'stdio', command: String(s.command), args: (s.args ?? []).map(String), env, enabled: true }
  return null
}

/** Minimal reader for Codex's [mcp_servers.<name>] tables: command, args, url and an env table. */
export function codexServers(toml) {
  const out = {}
  let cur = null, inEnv = false
  for (const raw of String(toml ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim()
    const head = /^\[mcp_servers\.("?)([^"\].]+)\1(\.env)?\]$/.exec(line)
    if (head) { cur = (out[head[2]] ??= {}); inEnv = Boolean(head[3]); continue }
    if (line.startsWith('[')) { cur = null; continue }
    const kv = cur && /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line)
    if (!kv) continue
    let value
    try { value = JSON.parse(kv[2].replace(/'/g, '"')) } catch { continue }
    if (inEnv) (cur.env ??= {})[kv[1]] = value
    else if (kv[1] === 'env' && typeof value === 'object') cur.env = value
    else cur[kv[1]] = value
  }
  return out
}

/** Servers found in Claude Code (~/.claude.json, the project's .mcp.json) and Codex (~/.codex/config.toml). */
export function findServers({ home = homedir(), projectDir = '' } = {}) {
  const found = {}
  const add = (from, servers) => { for (const [name, s] of Object.entries(servers ?? {})) { const e = toEntry(s); if (e && !found[name]) found[name] = { ...e, from } } }
  try { add('Claude Code', JSON.parse(read(join(home, '.claude.json')) ?? '{}').mcpServers) } catch { /* unreadable: skip */ }
  if (projectDir) try { add('project .mcp.json', JSON.parse(read(join(projectDir, '.mcp.json')) ?? '{}').mcpServers) } catch { /* skip */ }
  add('Codex', codexServers(read(join(home, '.codex', 'config.toml'))))
  return found
}

/** Settings ops for dsh's MCP manager (entry id "mcp"); Terrarium's own server is never imported. */
export const importOps = (found) => Object.entries(found)
  .filter(([name]) => name !== 'terrarium')
  .map(([name, { from, ...entry }]) => ({ op: 'set', path: ['servers', name], value: entry }))
