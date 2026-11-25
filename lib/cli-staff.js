// Claude Code and Codex as staff (SPEC §7.1). Each turn is one headless CLI process
// (`claude -p --output-format stream-json`, `codex exec --json`) that talks to the office through
// Terrarium's MCP server and nothing else. The process is hermetic by construction:
//  - Claude Code: --setting-sources "" (no user/project/local settings, so no user plugins, hooks
//    or CLAUDE.md), --strict-mcp-config with a file holding only Terrarium's server, and a
//    --settings file holding only Terrarium's hook.
//  - Codex: its own CODEX_HOME (config.toml and hooks.json written here; only auth.json is linked
//    from the user's home so the ChatGPT login keeps working).
// Permissions follow the office's "full access" setting like native staff; managers never get a
// shell or edit tools either way.
import { execFile as nodeExecFile, execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CLI_ENGINES = { 'claude-code': 'Claude Code', codex: 'Codex' }
/** 'claude-code' | 'codex' for a staff model value like "codex/gpt-6-luna", else null. */
export const engineOf = (model) => { const p = String(model ?? '').split('/')[0]; return Object.hasOwn(CLI_ENGINES, p) ? p : null }

export const MANAGER_ROLES = new Set(['Advisor', 'Lead'])
/**
 * What a CLI staff member may do:
 *  'manager'  Advisor / Lead, always: Terrarium's tools and read-only file tools, no shell, no edits
 *  'full'     the office runs with full access (the default): no sandbox, no approval prompts
 *  'write'    full access off, a building role: edits inside the task folder
 *  'read'     full access off, any other role: read-only
 */
export function accessOf(state, staff) {
  if (MANAGER_ROLES.has(staff?.role)) return 'manager'
  if (state.office?.fullAccess !== false) return 'full'
  return state.roles?.[staff?.role]?.permission === 'workspace-write' ? 'write' : 'read'
}

export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5' }, { id: 'claude-fable-5-2', name: 'Fable 5.2' },
]
export const RESULTS = ['done', 'passed', 'failed', 'blocked', 'needs_user']
export const HOOK_SCRIPT = fileURLToPath(new URL('./hook.mjs', import.meta.url))

// "codex-cli 0.167.0-alpha.3.2" -> [0, 167, 0]
const versionOf = (text) => (/(\d+)\.(\d+)\.(\d+)/.exec(String(text)) ?? []).slice(1).map(Number)
const newer = (a, b) => { for (let i = 0; i < 3; i++) if ((a[i] ?? -1) !== (b[i] ?? -1)) return (a[i] ?? -1) > (b[i] ?? -1); return false }
const versions = new Map()

/**
 * The Codex to run: the newest of the npm `codex` on PATH and the Codex desktop app's own CLI
 * (%LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe). OpenAI serves its newest models only to new clients.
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

/**
 * How to start a CLI without a shell. On Windows npm installs .cmd shims, which Node can only run
 * through cmd.exe; the shim's real target (a native .exe, or a .js run by node) is started directly.
 */
export function resolveCli(engine, { platform = process.platform, env = process.env, read = (f) => readFileSync(f, 'utf8'), exists = existsSync, codex = resolveCodex } = {}) {
  const name = { 'claude-code': 'claude', codex: 'codex' }[engine]
  if (!name) throw new Error(`unknown engine ${engine}`)
  if (platform !== 'win32') return { cmd: name, args: [] }
  let fromPath
  for (const dir of String(env.PATH ?? env.Path ?? '').split(';').filter(Boolean)) {
    const shim = join(dir, `${name}.cmd`)
    if (!exists(shim)) continue
    const target = [...read(shim).matchAll(/"%dp0%\\([^"]+?\.(?:exe|js))"/gi)].map((m) => join(dirname(shim), m[1])).find((p) => !/\\node\.exe$/i.test(p))
    if (target) fromPath = /\.js$/i.test(target) ? { cmd: 'node', args: [target] } : { cmd: target, args: [] }
    break
  }
  const pick = engine === 'codex' ? codex({ env, exists, fromPath }) : fromPath
  if (!pick) throw new Error(`${CLI_ENGINES[engine]} is not installed (no ${name} on PATH)`)
  return pick
}

/** The models the installed Codex offers ("codex debug models", visible ones), or [] when it cannot say. */
let codexModels = null
export async function listCodexModels({ resolve = resolveCli, run = (cmd, args) => new Promise((res, rej) => nodeExecFile(cmd, args, { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? rej(e) : res(out)))) } = {}) {
  if (codexModels) return codexModels
  try {
    const { cmd, args } = resolve('codex')
    // the catalog only: no config is loaded for it
    const j = JSON.parse(await run(cmd, [...args, 'debug', 'models']))
    const list = Array.isArray(j) ? j : j.models ?? j.data ?? []
    codexModels = list.filter((m) => (m.visibility ?? 'list') === 'list' && (m.slug ?? m.id)).map((m) => ({ id: m.slug ?? m.id, name: m.display_name ?? m.slug ?? m.id }))
  } catch { return [] } // not installed or not answering: ask again next time
  return codexModels
}

/** The model picker's two groups; a CLI that is not installed is left out. */
export async function cliCatalog({ resolve = resolveCli, codexList = listCodexModels } = {}) {
  const has = (e) => { try { resolve(e); return true } catch { return false } }
  const groups = []
  if (has('claude-code')) groups.push({ id: 'claude-code', name: 'Claude Code', models: CLAUDE_MODELS })
  if (has('codex')) { const models = await codexList({ resolve }); if (models.length) groups.push({ id: 'codex', name: 'Codex', models }) }
  return groups
}

/** The one hook Terrarium supplies: every tool call goes through lib/hook.mjs (heartbeat, Board activity, scope guard). */
export function hookSettings(script = HOOK_SCRIPT, node = /^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : 'node') {
  // never process.execPath blindly: inside the desktop app that is the app itself, not node
  const command = `"${node.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"`
  return { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 10 }] }] } }
}

const CLAUDE_READ_TOOLS = 'Read,Glob,Grep'
// variables that would move Claude Code off the user's subscription login or onto another endpoint
const CLAUDE_ENV_DROP = /^(ANTHROPIC_|CLAUDECODE$|CLAUDE_CODE_(?!GIT_BASH_PATH$))/

/**
 * Everything one turn needs, as data: the command, its arguments, its environment and the files to
 * write first. Pure, so tests can check that no path into the user's own agent config appears.
 * @param o.dir     this staff member's private folder under the office data dir
 * @param o.access  'manager' | 'full' | 'write' | 'read' (accessOf)
 */
export function cliPlan(engine, { dir, cwd = '', model = '', resume = '', access = 'read', mcpUrl, hookUrl = '', env = process.env, platform = process.platform, resolve = resolveCli, userHome = homedir(), hooks = hookSettings() }) {
  const { cmd, args: pre } = resolve(engine, { platform, env })
  if (engine === 'claude-code') {
    const mcpFile = join(dir, 'claude-mcp.json'), settingsFile = join(dir, 'claude-settings.json')
    const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !CLAUDE_ENV_DROP.test(k)))
    return {
      cmd, env: { ...childEnv, TERRARIUM_HOOK_URL: hookUrl }, link: null,
      files: [
        [mcpFile, JSON.stringify({ mcpServers: { terrarium: { type: 'http', url: mcpUrl } } })],
        [settingsFile, JSON.stringify({ ...hooks, disableClaudeAiConnectors: true })],
      ],
      args: [...pre, '-p', '--output-format', 'stream-json', '--verbose',
        '--setting-sources', '', '--settings', settingsFile,
        '--strict-mcp-config', '--mcp-config', mcpFile,
        ...(access === 'full'
          ? ['--permission-mode', 'bypassPermissions']
          // --restricted also confines the file tools to the folder and drops every code-running tool not named here
          : ['--restricted', '--tools', access === 'write' ? `${CLAUDE_READ_TOOLS},Edit,Write,Bash` : CLAUDE_READ_TOOLS,
            '--allowedTools', access === 'write' ? 'mcp__terrarium__*,Bash' : 'mcp__terrarium__*',
            '--permission-mode', access === 'write' ? 'acceptEdits' : 'dontAsk']),
        // nobody is there to answer a prompt: whatever would ask is refused instead of waiting
        '--permission-prompts', 'none', '--no-chrome', '--disable-slash-commands',
        ...(model ? ['--model', model] : []), ...(resume ? ['--resume', resume] : [])],
    }
  }
  const home = join(dir, 'codex-home')
  const sandbox = { full: 'danger-full-access', write: 'workspace-write' }[access] ?? 'read-only'
  const common = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', ...(model ? ['-m', model] : [])]
  return {
    cmd, env: { ...env, CODEX_HOME: home, TERRARIUM_HOOK_URL: hookUrl },
    // the login only; a hard link stays in step with the user's file, a copy is the fallback
    link: { from: join(env.CODEX_HOME || join(userHome, '.codex'), 'auth.json'), to: join(home, 'auth.json') },
    files: [
      [join(home, 'config.toml'), `# Written by Terrarium for each run. Nothing from your own Codex config is loaded.\napproval_policy = "never"\nsandbox_mode = "${sandbox}"\n\n[features]\napps = false\ncomputer_use = false\nbrowser_use = false\nbrowser_use_external = false\nin_app_browser = false\nplugins = false\nremote_plugin = false\nmulti_agent = false\nskill_mcp_dependency_install = false\n\n[mcp_servers.terrarium]\nurl = ${JSON.stringify(mcpUrl)}\n`],
      [join(home, 'hooks.json'), JSON.stringify(hooks)],
    ],
    // `exec resume` has no -s / -C: the sandbox comes from config.toml and the folder from the process cwd
    args: [...pre, ...common, ...(resume ? ['resume', resume, '-'] : ['-s', sandbox, ...(cwd ? ['-C', cwd] : []), '-'])],
  }
}

/** Writes a plan's files and links the Codex login. */
export function materialize(plan) {
  for (const [file, text] of plan.files) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
  if (!plan.link) return
  if (!existsSync(plan.link.from)) throw new Error('Codex is not logged in (run `codex login` once)')
  rmSync(plan.link.to, { force: true })
  try { linkSync(plan.link.from, plan.link.to) } catch { copyFileSync(plan.link.from, plan.link.to) }
}

/** Kill a CLI and everything it started. */
export function killTree(child, { platform = process.platform, spawn = nodeSpawn } = {}) {
  if (!child?.pid) return
  if (platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
  else { try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill() } }
}

/**
 * Folds one stream event into `r` ({ text, sessionId, costUsd, tokens, error }).
 * Returns a reason when the event shows something other than Terrarium's own setup loaded.
 */
export function readEvent(engine, ev, r) {
  if (engine === 'claude-code') {
    if (ev.session_id) r.sessionId = ev.session_id
    if (ev.type === 'system' && ev.subtype === 'init') {
      const servers = (ev.mcp_servers ?? []).map((s) => s.name ?? s).filter((n) => n !== 'terrarium')
      // cc-plugin-* ship inside the Claude Code binary itself (agents-md, telemetry, privacy...), not from the user's config
      const plugins = (ev.plugins ?? []).map((p) => p.name ?? p).filter((n) => !String(n).startsWith('cc-plugin-'))
      if (servers.length || plugins.length) return `isolation check failed: Claude Code loaded ${[...servers, ...plugins].join(', ')}`
    }
    if (ev.type === 'result') {
      r.costUsd += Number(ev.total_cost_usd) || 0
      if (ev.is_error) r.error = String(ev.result ?? ev.subtype ?? 'error'); else r.text = String(ev.result ?? '')
    }
    return null
  }
  if (ev.type === 'thread.started' && ev.thread_id) r.sessionId = ev.thread_id
  // Codex wraps its own error text in JSON ("model not supported", auth, quota…)
  const reason = (m) => { try { const j = JSON.parse(m); return j?.error?.message ?? j?.message ?? m } catch { return m } }
  if (ev.type === 'turn.failed' && ev.error?.message) r.error = reason(ev.error.message)
  else if (ev.type === 'error' && ev.message && !r.error) r.error = reason(ev.message)
  if (ev.type === 'turn.completed' && ev.usage) r.tokens += (Number(ev.usage.input_tokens) || 0) + (Number(ev.usage.output_tokens) || 0)
  const item = ev.item
  if (item?.type === 'agent_message' && item.text) r.text = item.text
  if (item?.type === 'mcp_tool_call' && item.server && item.server !== 'terrarium') return `isolation check failed: Codex called MCP server ${item.server}`
  return null
}

/**
 * Runs one turn. Resolves { text, sessionId, costUsd, tokens, error, code, stderr }; never rejects.
 * `signal` (STOP, interrupt, dispose) and the timeout kill the whole process tree.
 */
export function runTurn(engine, plan, { cwd, input, signal = null, timeoutMs = 30 * 60_000, spawn = nodeSpawn, kill = killTree, prepare = materialize } = {}) {
  return new Promise((resolve) => {
    const r = { text: '', sessionId: '', costUsd: 0, tokens: 0, error: '' }
    let stderr = '', buf = '', child = null, timer = null
    const finish = (code) => { clearTimeout(timer); signal?.removeEventListener('abort', stop); resolve({ ...r, code, stderr }) }
    const stop = (why = 'stopped') => { if (!r.error || why !== 'stopped') r.error = String(why); if (child) kill(child) }
    try {
      prepare(plan)
      // its own process group off Windows, so the whole tree can be signalled
      child = spawn(plan.cmd, plan.args, { cwd: cwd || undefined, env: plan.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    } catch (e) { r.error = String(e.message); return finish(-1) }
    const onStop = () => stop('stopped')
    if (signal?.aborted) onStop(); else signal?.addEventListener('abort', onStop, { once: true })
    timer = setTimeout(() => stop('timed out'), timeoutMs)
    child.stdout.on('data', (c) => {
      const lines = (buf + c).split('\n')
      buf = lines.pop()
      for (const line of lines) {
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        const breach = readEvent(engine, ev, r)
        if (breach) stop(breach)
      }
    })
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000) })
    child.on('error', (e) => { r.error ||= String(e.message); finish(-1) })
    child.on('close', (code) => { if (!r.error && code && !r.text) r.error = stderr.trim().slice(-300) || `exit ${code}`; finish(code) })
    child.stdin.on('error', () => { /* it died before reading the prompt: 'close' reports why */ })
    child.stdin.end(input)
  })
}

/** True when a turn failed because the session it was told to resume no longer exists. */
export const sessionGone = (out) => /no conversation found|no rollout found|session .*not found|thread .*not found|no (saved )?session/i.test(`${out.error} ${out.stderr ?? ''}`)

/** The last fenced ```json block (or bare {"result"…} object) carrying a result; null when absent or invalid. */
export function parseResult(text) {
  const s = String(text ?? '')
  const candidates = [...s.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1])
  const bare = s.lastIndexOf('{"result"')
  if (bare >= 0) candidates.push(s.slice(bare, s.lastIndexOf('}') + 1))
  for (const c of candidates.reverse()) {
    let j
    try { j = JSON.parse(c) } catch { continue }
    if (!RESULTS.includes(j?.result)) continue
    return { result: j.result, note: String(j.note ?? '').slice(0, 400), report: String(j.report ?? ''), evidence: String(j.evidence ?? '') }
  }
  return null
}
