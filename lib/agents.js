// Agent CLIs as staff (SPEC §7.1): Claude Code and Codex run headless in the task's folder with the
// brief on stdin. Their sessions are resumed for follow-ups (send-backs, re-asks). They cannot call
// terrarium_* tools yet (no MCP server), so they end with a JSON result block that Terrarium applies:
// the spec's "text brief in, JSON block out" fallback.
import { execFile as nodeExecFile, execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CLI_AGENTS = ['claude-code', 'codex']
const BIN = { 'claude-code': 'claude', codex: 'codex', 'codex-path': 'codex' } // codex-path: the npm `codex` on PATH
export const RESULTS = ['done', 'passed', 'failed', 'blocked', 'needs_user']

/**
 * How to start a CLI without a shell. On Windows npm installs .cmd shims, which Node can only run
 * through cmd.exe; the shim's real target (a native .exe, or a .js run by node) is started directly.
 */
// "codex-cli 0.167.0-alpha.3.2" -> [0, 167, 0]
const versionOf = (text) => (/(\d+)\.(\d+)\.(\d+)/.exec(String(text)) ?? []).slice(1).map(Number)
const newer = (a, b) => { for (let i = 0; i < 3; i++) if ((a[i] ?? -1) !== (b[i] ?? -1)) return (a[i] ?? -1) > (b[i] ?? -1); return false }
const versions = new Map()

/**
 * The Codex to run. The Codex desktop app carries its own, usually newer, CLI
 * (%LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe) next to any npm-installed `codex` on PATH, and
 * OpenAI only serves its newest models to new enough clients ("model not supported"), so the newest wins.
 */
export function resolveCodex({ env = process.env, exists = existsSync, list = (d) => readdirSync(d), version = (cmd, args) => execFileSync(cmd, [...args, '--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true }), fromPath } = {}) {
  const found = []
  if (fromPath) found.push(fromPath)
  const bin = join(String(env.LOCALAPPDATA ?? ''), 'OpenAI', 'Codex', 'bin')
  if (env.LOCALAPPDATA && exists(bin)) {
    for (const build of list(bin)) { const exe = join(bin, build, 'codex.exe'); if (exists(exe)) found.push({ cmd: exe, args: [] }) }
  }
  let best = null, bestV = []
  for (const c of found) {
    const key = [c.cmd, ...c.args].join(' ')
    if (!versions.has(key)) { try { versions.set(key, versionOf(version(c.cmd, c.args))) } catch { versions.set(key, []) } }
    const v = versions.get(key)
    if (!best || newer(v, bestV)) { best = c; bestV = v }
  }
  return best
}

export function resolveCli(agent, { platform = process.platform, env = process.env, read = (f) => readFileSync(f, 'utf8'), exists = existsSync, codex = resolveCodex } = {}) {
  const name = BIN[agent]
  if (!name) throw new Error(`unknown agent ${agent}`)
  if (platform !== 'win32') return { cmd: name, args: [] }
  if (agent === 'codex') {
    let fromPath
    try { fromPath = resolveCli('codex-path', { platform, env, read, exists }) } catch { fromPath = undefined }
    const pick = codex({ env, exists, fromPath })
    if (pick) return pick
  }
  const shimName = agent === 'codex-path' ? 'codex' : name
  const dirs = String(env.PATH ?? env.Path ?? '').split(';').filter(Boolean)
  for (const dir of dirs) {
    const shim = join(dir, `${shimName}.cmd`)
    if (!exists(shim)) continue
    const targets = [...read(shim).matchAll(/"%dp0%\\([^"]+?\.(?:exe|js))"/gi)].map((m) => join(dirname(shim), m[1]))
      .filter((p) => !/\\node\.exe$/i.test(p))
    const target = targets[0]
    if (!target) break
    return /\.js$/i.test(target) ? { cmd: 'node', args: [target] } : { cmd: target, args: [] }
  }
  throw new Error(`${shimName} was not found on PATH; install it or check the Agents entry on the Models page`)
}

// Claude Code takes these ids (or no --model for its own default); it has no command that lists them.
export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5' }, { id: 'claude-fable-5-2', name: 'Fable 5.2' },
]

/** The models the newest installed Codex offers ("codex debug models", visible ones), or [] when it cannot say. */
let codexModels = null
export async function listCodexModels({ run = (cmd, args) => new Promise((res, rej) => nodeExecFile(cmd, args, { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? rej(e) : res(out)))) } = {}) {
  if (codexModels) return codexModels
  try {
    const { cmd, args } = resolveCli('codex')
    const j = JSON.parse(await run(cmd, [...args, 'debug', 'models']))
    const list = Array.isArray(j) ? j : j.models ?? j.data ?? []
    codexModels = list.filter((m) => (m.visibility ?? 'list') === 'list' && (m.slug ?? m.id))
      .map((m) => ({ id: m.slug ?? m.id, name: m.display_name ?? m.slug ?? m.id }))
  } catch { codexModels = [] }
  return codexModels
}

/**
 * The environment a CLI runs with. Claude Code bills an ANTHROPIC_API_KEY in the environment instead of the
 * user's Claude login, so that key (set for API models) is left out: CLI staff and the Claude Code model use the
 * subscription. Set TERRARIUM_CLAUDE_USE_API_KEY=1 to keep it.
 */
export function cliEnv(agent, env = process.env) {
  if (agent !== 'claude-code' || env.TERRARIUM_CLAUDE_USE_API_KEY === '1' || !('ANTHROPIC_API_KEY' in env)) return env
  const { ANTHROPIC_API_KEY, ...rest } = env
  return rest
}

/** CLI arguments. `write` comes from the role's permission; the prompt always goes on stdin. */
export function cliArgs(agent, { cwd, model = '', resume = '', write = false, full = false, lastMessageFile = '', mcpConfigFile = '', mcpUrl = '', settingsFile = '', codexHooks = false }) {
  if (agent === 'claude-code') {
    return ['-p', '--output-format', 'json', '--permission-mode', full ? 'bypassPermissions' : write ? 'acceptEdits' : 'plan',
      ...(settingsFile ? ['--settings', settingsFile] : []),
      ...(mcpConfigFile ? ['--mcp-config', mcpConfigFile, '--allowedTools', 'mcp__terrarium'] : []),
      ...(model ? ['--model', model] : []), ...(resume ? ['--resume', resume] : []), ...(cwd ? ['--add-dir', cwd] : [])]
  }
  if (agent === 'codex') {
    const common = ['--json', '--skip-git-repo-check', ...(lastMessageFile ? ['-o', lastMessageFile] : []), ...(model ? ['-m', model] : []),
      ...(mcpUrl ? ['-c', `mcp_servers.terrarium.url=${JSON.stringify(mcpUrl)}`] : []),
      // Terrarium wrote this run's hook file itself, so it needs no persisted hook trust
      ...(codexHooks ? ['--dangerously-bypass-hook-trust'] : [])]
    return resume
      // exec resume has no -s flag: the access mode goes in as a config override
      ? ['exec', ...common, '-c', `sandbox_mode=${JSON.stringify(full ? 'danger-full-access' : write ? 'workspace-write' : 'read-only')}`, 'resume', resume, '-']
      : ['exec', ...common, '-s', full ? 'danger-full-access' : write ? 'workspace-write' : 'read-only', ...(cwd ? ['-C', cwd] : []), '-']
  }
  throw new Error(`unknown agent ${agent}`)
}

/** { text, sessionId, costUsd, isError } from a finished run. */
export function parseCliOutput(agent, stdout, lastMessage = '') {
  if (agent === 'claude-code') {
    let j = null
    try { j = JSON.parse(stdout) } catch {
      // stream noise before the result: take the last JSON line
      const line = String(stdout).trim().split('\n').reverse().find((l) => l.trim().startsWith('{'))
      try { j = JSON.parse(line) } catch { /* unparsable */ }
    }
    const isError = Boolean(j?.is_error) || !j
    // on an error Claude Code puts the reason ("Failed to authenticate…") in result
    return { text: isError ? '' : String(j?.result ?? ''), sessionId: j?.session_id ?? '', costUsd: Number(j?.total_cost_usd) || 0, error: isError ? String(j?.result ?? '') : '', isError }
  }
  let sessionId = ''
  let text = ''
  let error = ''
  let tokens = 0
  // Codex's own error text, unwrapped from its JSON envelope ("model not supported", auth, quota…)
  const reason = (m) => { try { const j = JSON.parse(m); return j?.error?.message ?? j?.message ?? m } catch { return m } }
  for (const line of String(stdout).split('\n')) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === 'thread.started' && ev.thread_id) sessionId = ev.thread_id
    if (ev.type === 'turn.failed' && ev.error?.message) error = reason(ev.error.message)
    else if (ev.type === 'error' && ev.message && !error) error = reason(ev.message)
    if (ev.type === 'turn.completed' && ev.usage) tokens += (Number(ev.usage.input_tokens) || 0) + (Number(ev.usage.output_tokens) || 0)
    const item = ev.item ?? ev.msg
    if (item && (item.type === 'agent_message' || item.item_type === 'assistant_message') && item.text) text = item.text
  }
  return { text: lastMessage || text, sessionId, costUsd: 0, tokens, error, isError: !(lastMessage || text) }
}

/** The last fenced ```json block (or bare {...} object) carrying a result, normalised; null when absent or invalid. */
export function parseResult(text) {
  const s = String(text ?? '')
  const candidates = [...s.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1])
  const bare = s.lastIndexOf('{"result"')
  if (bare >= 0) candidates.push(s.slice(bare, s.lastIndexOf('}') + 1))
  for (const c of candidates.reverse()) {
    let j
    try { j = JSON.parse(c) } catch { continue }
    if (!RESULTS.includes(j?.result)) continue
    return {
      result: j.result,
      note: String(j.note ?? '').slice(0, 400),
      report: String(j.report ?? ''),
      evidence: String(j.evidence ?? ''),
      checked: Array.isArray(j.checked) ? j.checked.map(Number).filter(Number.isInteger) : [],
      question: String(j.question ?? ''),
      options: Array.isArray(j.options) ? j.options.map(String).slice(0, 6) : [],
    }
  }
  return null
}

export const RESULT_PROTOCOL = [
  'If you have terrarium_* tools in this run, use them: terrarium_progress as you go, terrarium_check for each requirement you verify, and finish with terrarium_hand_off.',
  'Either way, end your final message with exactly one fenced JSON block (Terrarium uses it if you did not hand off with the tool):',
  '```json',
  '{"result": "done | passed | failed | blocked | needs_user", "note": "one line for the next person", "report": "what you did, decisions, files, commands, results", "evidence": "test output or other proof", "checked": [0, 1], "question": "only for needs_user", "options": ["only for needs_user"]}',
  '```',
  '"checked" lists the indexes of the requirements you verified. Builders: done when the requirements are met (commit your work in this folder). Testers and reviewers: passed or failed, never fix anything.',
].join('\n')

/** Runs one CLI turn. Resolves { code, stdout, stderr, lastMessage }; never throws for a non-zero exit. */
export const HOOK_SCRIPT = fileURLToPath(new URL('./hook.mjs', import.meta.url))

/** Claude Code settings that route tool events through lib/hook.mjs (heartbeat + scope guard). */
export function hookSettings(script = HOOK_SCRIPT) {
  const command = `node "${script}"`
  return {
    hooks: {
      PreToolUse: [{ matcher: 'Write|Edit|MultiEdit|NotebookEdit|apply_patch', hooks: [{ type: 'command', command, timeout: 10 }] }],
      PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 10 }] }],
      // heartbeat at the start and end of a session (SPEC §7.3)
      SessionStart: [{ hooks: [{ type: 'command', command, timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command, timeout: 10 }] }],
    },
  }
}

export function runCli(agent, { cwd, input, args, spawn = nodeSpawn, timeoutMs = 30 * 60_000, resolve: resolveOpts, mcpUrl = '', hookUrl = '', signal = null } = {}) {
  const { cmd, args: pre } = resolveCli(agent, resolveOpts)
  const tmp = mkdtempSync(join(tmpdir(), 'terrarium-run-'))
  const lastMessageFile = agent === 'codex' ? join(tmp, 'last.txt') : ''
  // Claude Code reads MCP servers from a file; keeping the run's token out of the command line
  const mcpConfigFile = mcpUrl && agent === 'claude-code' ? join(tmp, 'mcp.json') : ''
  if (mcpConfigFile) writeFileSync(mcpConfigFile, JSON.stringify({ mcpServers: { terrarium: { type: 'http', url: mcpUrl } } }))
  const settingsFile = hookUrl && agent === 'claude-code' ? join(tmp, 'settings.json') : ''
  // Codex reads hooks from the project's .codex/hooks.json: written for this run (only when the project
  // has none of its own), removed afterwards, and kept out of commits and the scope check (lib/git.js)
  const codexHookFile = hookUrl && agent === 'codex' && cwd ? join(cwd, '.codex', 'hooks.json') : ''
  const ownHookFile = codexHookFile && !existsSync(codexHookFile)
  if (ownHookFile) { mkdirSync(dirname(codexHookFile), { recursive: true }); writeFileSync(codexHookFile, JSON.stringify(hookSettings())) }
  if (settingsFile) writeFileSync(settingsFile, JSON.stringify(hookSettings()))
  const full = [...pre, ...(typeof args === 'function' ? args(lastMessageFile, mcpConfigFile, settingsFile, Boolean(ownHookFile)) : args)]
  return new Promise((resolve) => {
    // the hook script finds Terrarium through the environment: no token on any command line
    const env = cliEnv(agent, hookUrl ? { ...process.env, TERRARIUM_HOOK_URL: hookUrl } : process.env)
    const child = spawn(cmd, full, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-8000) })
    const timer = setTimeout(() => { child.kill(); stderr += '\n[timed out]' }, timeoutMs)
    // STOP: the office aborts the run; the CLI is killed and the run ends like a failure
    signal?.addEventListener('abort', () => { stderr += '\n[stopped]'; child.kill() }, { once: true })
    const done = (code) => {
      clearTimeout(timer)
      let lastMessage = ''
      if (lastMessageFile) { try { lastMessage = readFileSync(lastMessageFile, 'utf8') } catch { /* none written */ } }
      rmSync(tmp, { recursive: true, force: true })
      if (ownHookFile) rmSync(codexHookFile, { force: true })
      resolve({ code, stdout, stderr, lastMessage })
    }
    child.on('error', (e) => { stderr += String(e.message); done(-1) })
    child.on('close', done)
    child.stdin.end(input)
  })
}
