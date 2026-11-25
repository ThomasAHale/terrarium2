// Runner: turns staff cards into running agents (SPEC §3, §6.1, §4.3).
// Each staff member with a model gets their own dsh session on that model; the runner wakes
// them when work they can take is ready, nudges them when they go quiet holding a task, and
// sends the Advisor batched office updates. Code decides who wakes; models do the work.
// The dsh services (sessionController, settings, agents) are passed in, so this stays testable.
import { randomUUID } from 'node:crypto'
import { dailyCapReached, pickNext } from './dispatcher.js'
import { kindOf } from './models.js'
import { CLI_AGENTS, RESULT_PROTOCOL, cliArgs, parseCliOutput, parseResult, runCli } from './agents.js'
import { runAcp } from './acp.js'
import { brief as defaultBrief } from './brief.js'

export const PROVIDER_PREFIX = 'tr-'
export const MAX_NUDGES = 2
export const RETRY_MS = 10 * 60_000 // a staff member whose start failed is tried again after this
const DIGEST_TYPES = new Set(['task.handed_off', 'task.created', 'inbox.answered', 'staff.left', 'office.stop', 'office.resume', 'staff.updated'])

// Protocol and default endpoint per Models-page provider. The Base URL field overrides it.
export const PROVIDER_API = {
  deepseek: { api: 'openai-completions', baseURL: 'https://api.deepseek.com' },
  anthropic: { api: 'anthropic-messages', baseURL: 'https://api.anthropic.com' },
  openai: { api: 'openai-completions', baseURL: 'https://api.openai.com/v1' },
  gemini: { api: 'google-generative-ai', baseURL: 'https://generativelanguage.googleapis.com/v1beta' },
  openrouter: { api: 'openai-completions', baseURL: 'https://openrouter.ai/api/v1' },
  'openai-compatible': { api: 'openai-completions', baseURL: '' },
}

/** Provider id a Models-page entry is registered under in dsh (prefixed: never clobbers the user's own providers). */
export const providerIdOf = (entry) => PROVIDER_PREFIX + String(entry.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '')

/**
 * The llm-pi-ai provider config for a Models-page entry, or null when it cannot run as a model.
 * Local entries need the port their engine is listening on.
 */
export function providerConfig(entry, port) {
  const kind = kindOf(entry)
  if (kind === 'api') {
    const p = PROVIDER_API[entry.provider]
    if (!p) return null
    return {
      displayName: `Terrarium · ${entry.name}`,
      api: p.api,
      baseURL: entry.baseURL || p.baseURL,
      ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
      models: [{ id: entry.model, name: entry.model }],
    }
  }
  if (kind === 'local' && port) {
    return {
      displayName: `Terrarium · ${entry.name} (local)`,
      api: 'openai-completions',
      baseURL: `http://127.0.0.1:${port}/v1`, // llama.cpp, vLLM, ollama and strata all serve the OpenAI routes under /v1
      // shortcut: llama.cpp-style servers ignore the key, but the adapter needs one; set a real env var if your server checks it
      apiKeyEnv: 'TERRARIUM_LOCAL_KEY',
      // ollama only knows the model by its tag; staff still see the profile name
      models: [{ id: entry.engine === 'ollama' && entry.file ? entry.file : entry.name, name: entry.name, ...(entry.context ? { contextWindow: Number(entry.context) } : {}) }],
    }
  }
  return null // agent entries run through their own CLIs, not as a dsh model
}

/** Staff model values are "provider/model"; model ids may contain '/', provider ids do not. */
export function parseRoute(value) {
  const s = String(value ?? '').trim()
  const i = s.indexOf('/')
  return i > 0 ? { provider: s.slice(0, i), model: s.slice(i + 1) } : null
}

/** A staff member's route: "provider/model", or the harness default when the model is blank. */
export const routeOf = (staff) => (String(staff?.model ?? '').trim() ? parseRoute(staff.model) : { provider: '', model: '' })

export function introPrompt(state, staff, { cli = false } = {}) {
  const role = state.roles[staff.role]
  const advisor = staff.role === 'Advisor'
  // CLI agents cannot call tools: one task per run, the brief below says what and where, they answer with a result block
  if (cli) return `You are ${staff.name}, role ${staff.role} in the Terrarium office. Each run gives you one task: do it in the folder named below, inside its scope.`
  return [
    `You are ${staff.name}, staff id ${staff.id}, role ${staff.role} in the Terrarium office.`,
    role?.description ?? '',
    '',
    advisor
      ? 'You run the office. The user talks to you in this chat. Turn what they ask for into tasks (terrarium_create_task) with clear requirements, priorities and roles; keep the goal bar current (terrarium_set_goal); adjust priorities and assignments (terrarium_update_task); check the office with terrarium_overview. Before hiring anyone or changing a model, see every available model with terrarium_models and pick what fits the work (cheap or local models for routine work, strong ones for reviews); do not put everyone on your own model. Office updates arrive here as messages; act on them. You never build or test yourself; review work at your stage with terrarium_next_task. For plans and reviews that matter, ask a critic sub-agent (your subagent tool) for a second opinion first. Messages the user sends from an editor arrive from user; answer them with terrarium_message to user.'
      : `Work comes from the office, not from this chat. When told work is waiting, call terrarium_next_task with staffId ${staff.id}, do the task inside its scope, keep terrarium_progress current, tick requirements with terrarium_check, and finish with terrarium_hand_off. Ask the user only through terrarium_ask.`,
    'Never spend money, publish anything, or create, change or use credentials or accounts yourself: those always go to the user as needs_user (terrarium_ask, or hand off with result needs_user).',
    `Always pass staffId ${staff.id} to terrarium tools.`,
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n')
}

/** One line per event the Advisor should hear about, or null. */
export function digestLine(state, ev) {
  const d = ev.data ?? {}
  const t = state.tasks[d.id] ?? state.archived?.[d.id]
  const who = (id) => state.staff[id]?.name ?? id
  switch (ev.type) {
    case 'task.handed_off': return t ? `${t.id} "${t.title}": ${who(ev.by)} → ${d.result}${d.note ? ` (${String(d.note).slice(0, 160)})` : ''}; now ${t.status}${d.result === 'failed' && t.attempts >= 3 ? ` (failed ${t.attempts} times: split it, re-scope it or cancel it)` : ''}` : null
    case 'task.created': return ev.by !== 'user' && ev.by !== 'system' && state.staff[ev.by]?.role === 'Advisor' ? null : t ? `new task ${t.id} "${t.title}" from ${who(ev.by)} (${t.status})` : null
    case 'inbox.answered': {
      const item = state.inbox[d.id]
      return item ? `user answered ${item.kind}${item.taskId ? ` on ${item.taskId}` : ''}: ${String(d.answer).slice(0, 160)}` : null
    }
    case 'staff.left': return `${d.id} left the office`
    case 'office.stop': return 'the user stopped the office'
    // a model or CLI that fails is a failure, not a stall: say so, with the error (retries are not news)
    case 'staff.updated':
      if (d.runError && !String(d.runError).startsWith('provider trouble')) return `${who(d.id)} cannot run: ${String(d.runError).slice(0, 220)}. Their work waits; change their model (terrarium_models, terrarium_update_staff) or give it to someone else.`
      if (d.model && d.note) return `${who(d.id)} switched to their fallback model ${d.model} (${String(d.note).slice(0, 160)})`
      return null
    case 'office.resume': return 'the user resumed the office'
    default: return null
  }
}

/**
 * @param o.store       office store
 * @param o.controller  dsh sessionController (create, selectModel, rename, prompt, resolveAgent)
 * @param o.agents      dsh agents service (optional; withoutInitiator)
 * @param o.log         (msg) => void
 * @param o.debounceMs  coalesce bursts of events into one dispatch
 */
export function createRunner({
  store, controller, agents = null, log = () => {}, debounceMs = 400, timers = globalThis,
  getProfiles = () => [], prepareTask = async () => undefined, runAgent = runCli, briefFor = defaultBrief,
  mcpFor = null, runAcpAgent = runAcp, rotateAfter = 80, tokenMeter = null, permissionPresets = null, runText = null,
}) {
  const busy = new Set() // staff ids with a prompt in flight / agent running
  const nudges = new Map() // `${staffId}:${taskId}` -> count
  const wakes = new Map() // `${staffId}:${taskId}` -> times woken for it without claiming
  const models = new Map() // staffId -> model value last applied to their session
  const perms = new Map() // staffId -> `${sessionId}:${preset}` last applied
  let digest = []
  let timer = null
  let disposed = false
  const running = new Map() // staffId -> AbortController of a CLI / ACP run (STOP kills it)
  const pending = new Map() // staffId -> orders to deliver when their current turn ends
  const sent = new Map() // staffId -> prompts sent to their current session (Advisor rotation)

  const outside = (fn) => (agents?.withoutInitiator ? agents.withoutInitiator(fn) : fn())
  const fail = (staffId, e) => {
    const message = String(e?.message ?? e)
    log(`terrarium runner: ${staffId}: ${message}`)
    const staff = store.state.staff[staffId]
    if (!staff) return
    const transient = /\b(429|5\d\d)\b|rate.?limit|overloaded|timeout|timed out|ECONN|ETIMEDOUT|EAI_AGAIN|service unavailable|temporarily unavailable/i.test(message)
    const tries = (backoff.get(staffId) ?? 0) + 1
    // provider trouble: back off (30 s, 60 s, 2 min), then switch once to the fallback model
    if (transient && tries <= 3) {
      backoff.set(staffId, tries)
      const wait = 30_000 * 2 ** (tries - 1)
      store.append('staff.updated', { id: staffId, runError: `provider trouble, retrying in ${wait / 1000} s: ${message.slice(0, 200)}` }, 'system')
      timers.setTimeout(() => { if (store.state.staff[staffId]?.runError?.startsWith('provider trouble')) store.append('staff.updated', { id: staffId, runError: '' }, 'system') }, wait)
      return
    }
    const fallback = staff.fallbackModel || store.state.roles[staff.role]?.fallbackModel
    if (fallback && staff.model !== fallback) {
      backoff.delete(staffId)
      store.append('staff.updated', { id: staffId, model: fallback, runError: '', note: `switched to fallback after: ${message.slice(0, 200)}` }, 'system')
      return
    }
    // nothing available: their task stays in the queue (no attempt is counted); outages are retried every 5 min
    if (transient) timers.setTimeout(() => { backoff.delete(staffId); if (store.state.staff[staffId]?.runError) store.append('staff.updated', { id: staffId, runError: '' }, 'system') }, 5 * 60_000)
    store.append('staff.updated', { id: staffId, runError: message.slice(0, 300), runErrorAt: Date.now() }, 'system')
  }
  const backoff = new Map() // staffId -> consecutive provider failures
  let retryTimer = null
  const retrySoon = () => {
    if (retryTimer || disposed) return
    retryTimer = timers.setTimeout(() => { retryTimer = null; schedule() }, RETRY_MS)
    retryTimer?.unref?.() // never keeps the process alive on its own
  }

  async function ensureSession(staff) {
    let sessionId = staff.sessionId
    if (!sessionId) {
      const cwd = store.state.office.projectDir || undefined
      const made = await controller.create({ sessionId: `session-${randomUUID()}`, ...(cwd ? { cwd } : {}) })
      sessionId = made.sessionId
      store.append('staff.updated', { id: staff.id, sessionId, runError: '' }, 'system')
      try { await controller.rename({ sessionId, title: `Terrarium · ${staff.name} (${staff.role})` }) } catch { /* a title is cosmetic */ }
      models.delete(staff.id)
    }
    // SPEC §9: full access (no approval prompts) when the office says so, else the role's preset
    // (Tester/Researcher/Reviewer read-only, builders workspace-write); re-applied when either changes
    const preset = store.state.office.fullAccess === false ? store.state.roles[staff.role]?.permission : 'danger-full-access'
    if (preset && permissionPresets?.set && perms.get(staff.id) !== `${sessionId}:${preset}`) {
      try {
        const resolved = await controller.resolveAgent(sessionId)
        const session = (resolved?.agent ?? resolved)?.session
        if (session) { await permissionPresets.set(session, preset); perms.set(staff.id, `${sessionId}:${preset}`) }
      } catch (e) { log(`terrarium runner: permission ${preset} for ${staff.name}: ${e.message}`) }
    }
    const route = routeOf(staff)
    if (route?.provider && route.provider !== 'agent' && models.get(staff.id) !== staff.model) {
      const effort = store.state.roles[staff.role]?.effort
      await controller.selectModel({ sessionId, ...route, ...(effort ? { reasoningEffort: effort } : {}) })
      models.set(staff.id, staff.model)
    }
    return sessionId
  }

  async function send(staffId, text, { intro = false } = {}) {
    const staff = store.state.staff[staffId]
    if (!staff || busy.has(staffId) || disposed) return false
    busy.add(staffId)
    try {
      const fresh = !staff.sessionId
      const sessionId = await ensureSession(staff)
      const body = fresh || intro ? `${introPrompt(store.state, store.state.staff[staffId])}\n\n${text}` : text
      sent.set(staffId, (sent.get(staffId) ?? 0) + 1)
      await outside(() => controller.prompt({
        requestId: `terrarium-${randomUUID()}`, sessionId, mode: 'queue', content: [{ type: 'text', text: body }],
      }, AbortSignal.timeout(30_000)))
      backoff.delete(staffId)
      if (store.state.staff[staffId]?.runError) store.append('staff.updated', { id: staffId, runError: '' }, 'system')
      // Release the slot when that agent's whole turn ends, then look for more work.
      const resolved = await controller.resolveAgent(sessionId)
      const agent = resolved?.agent ?? resolved
      if (agent?.whenIdle) {
        agent.whenIdle().then(() => { busy.delete(staffId); meter(staffId, agent); onIdle(staffId) }, () => { busy.delete(staffId); schedule() })
      } else {
        busy.delete(staffId)
      }
      return true
    } catch (e) {
      busy.delete(staffId)
      fail(staffId, e)
      return false
    }
  }

  // An agent went quiet. Holding a task without handing it off gets a bounded number of nudges.
  function onIdle(staffId) {
    const queued = pending.get(staffId)
    if (queued?.length && !store.state.office.stopped) {
      pending.delete(staffId)
      send(staffId, queued.join('\n'))
      return
    }
    const held = Object.values(store.state.tasks).find((t) => t.assignee === staffId && t.status === 'in_progress')
    if (held && !store.state.office.stopped) {
      const key = `${staffId}:${held.id}`
      const n = nudges.get(key) ?? 0
      if (n < MAX_NUDGES) {
        nudges.set(key, n + 1)
        send(staffId, `You still have ${held.id} "${held.title}" in progress. Continue it, or finish with terrarium_hand_off (result done, failed, blocked or needs_user).`)
        return
      }
    }
    schedule()
  }

  // One pass: wake everyone who has work waiting, and give the Advisor its digest.
  function tick() {
    timer = null
    if (disposed) return
    const s = store.state
    if (s.office.stopped || dailyCapReached(s)) return
    // How many people are running on each provider right now, and the limit for each: the office's
    // per-provider limit, and for Terrarium's own local engines ("tr-<name>") that profile's slots.
    const providerOf = (x) => routeOf(x)?.provider ?? ''
    const runningOn = {}
    for (const id of busy) { const p = providerOf(s.staff[id] ?? {}); if (p) runningOn[p] = (runningOn[p] ?? 0) + 1 }
    const slots = Object.fromEntries(getProfiles().filter((p) => kindOf(p) === 'local').map((p) => [providerIdOf(p), Math.max(1, Number(p.slots) || 1)]))
    const limitOf = (p) => Math.min(s.office.providerLimit || 4, slots[p] ?? Infinity)
    for (const staff of Object.values(s.staff)) {
      const prov = providerOf(staff)
      if (prov && prov !== 'agent' && (runningOn[prov] ?? 0) >= limitOf(prov)) continue
      // a failed start is not retried in a loop: the error stays on the card until the user edits them
      // a failed start waits RETRY_MS before another try (not forever): models come back, logins get renewed
      if (staff.paused || busy.has(staff.id) || !routeOf(staff)) continue
      // provider trouble has its own backoff timer that clears the error
      if (staff.runError && (staff.runError.startsWith('provider trouble') || Date.now() - (staff.runErrorAt ?? 0) < RETRY_MS)) { retrySoon(); continue }
      // capacity (SPEC §4.1): someone who can hold 2 tasks is woken while they hold fewer
      if (Object.values(s.tasks).filter((t) => t.assignee === staff.id && t.status === 'in_progress').length >= (staff.capacity ?? 1)) continue
      const next = pickNext(s, staff.id)
      if (!next) continue
      const textOnly = getProfiles().find((p) => kindOf(p) === 'local' && p.toolCalling === false && providerIdOf(p) === routeOf(staff).provider)
      if (routeOf(staff).provider === 'agent') startCliWork(staff)
      else if (textOnly && runText) startCliWork(staff, { agent: 'text', name: textOnly.name })
      else {
        const wakeKey = `${staff.id}:${next.id}`
        const woken = wakes.get(wakeKey) ?? 0
        if (woken > MAX_NUDGES) continue // SPEC §3.2 "nothing loops forever": it stays on the board for someone else
        if (woken === MAX_NUDGES) digest.push(`${staff.name} was told ${MAX_NUDGES + 1} times about ${next.id} "${next.title}" and has not taken it; their model may not be calling tools. Check them or give the task to someone else.`)
        wakes.set(wakeKey, woken + 1)
        runningOn[prov] = (runningOn[prov] ?? 0) + 1
        send(staff.id, `Work is waiting for you (${next.id} "${next.title}"). Call terrarium_next_task with staffId ${staff.id}.`)
      }
    }
    const advisor = Object.values(s.staff).find((x) => x.role === 'Advisor' && !x.paused && routeOf(x) && routeOf(x).provider !== 'agent')
    if (advisor && digest.length && !busy.has(advisor.id)) {
      const lines = digest.splice(0)
      send(advisor.id, `Office update:\n${lines.map((l) => `- ${l}`).join('\n')}`)
    }
  }

  // Claude Code / Codex staff: Terrarium claims for them, runs the CLI in the task's folder, applies the result.
  function startCliWork(staff, override = null) {
    const id = staff.id
    const entryName = parseRoute(staff.model).model
    // agent/claude-code:<model> and agent/codex:<model> run that CLI on that model with no Models-page entry
    const direct = /^(claude-code|codex):(.*)$/.exec(entryName)
    const entry = override ?? getProfiles().find((p) => kindOf(p) === 'agent' && p.name === entryName)
      ?? (direct ? { agent: direct[1], name: entryName, model: direct[2] === 'default' ? '' : direct[2] } : null)
    if (!entry) return fail(id, `no Agents entry named ${entryName} on the Models page`)
    if (![...CLI_AGENTS, 'acp', 'text'].includes(entry.agent)) return fail(id, `unknown agent kind ${entry.agent}`)
    if (entry.agent === 'acp' && !entry.command) return fail(id, `the ACP entry ${entry.name} has no command`)
    const task = pickNext(store.state, id)
    if (!task) return
    busy.add(id)
    store.append('task.claimed', { id: task.id, staffId: id }, id)
    store.append('staff.updated', { id, status: 'working' }, id)
    const access = mcpFor ? mcpFor(id) : null // this run's own MCP token, revoked when it ends
    const abort = new AbortController()
    running.set(id, abort)
    ;(async () => {
      try {
        const cwd = await prepareTask(store.state.tasks[task.id], store.state.staff[id])
        const write = (store.state.roles[staff.role]?.permission ?? 'workspace-write') === 'workspace-write'
        const full = store.state.office.fullAccess !== false
        const timeoutMs = Math.max(10, (store.state.tasks[task.id].budgetMin || 45) * 1.5) * 60_000
        const saved = String(store.state.staff[id]?.cliSessions?.[task.id] ?? '')
        // stored as "<agent>:<session>"; an older bare id or another CLI's session is not resumed
        let resume = saved.startsWith(`${entry.agent}:`) ? saved.slice(entry.agent.length + 1) : ''
        const dropSession = () => { resume = ''; store.append('staff.updated', { id, cliSessions: { ...(store.state.staff[id]?.cliSessions ?? {}), [task.id]: '' } }, 'system') }
        let input = `${introPrompt(store.state, store.state.staff[id], { cli: true })}\n\n${briefFor(store.state, task.id, id, { workdir: cwd, tools: false })}\n\n${RESULT_PROTOCOL}`
        let parsed = null, out = null, cliError = ''
        const history = [] // text-only models: the conversation so far, for the one re-ask
        for (let round = 0; round < 2 && !parsed; round++) {
          let o
          if (entry.agent === 'text') {
            history.push({ role: 'user', content: input })
            out = await runText(entry.name, history, { signal: abort.signal, timeoutMs })
            history.push({ role: 'assistant', content: out.text })
            o = { text: out.text, sessionId: 'text', costUsd: 0 }
            resume = 'text'
          } else if (entry.agent === 'acp') {
            out = await runAcpAgent({ command: entry.command, cwd, input, resume, write, mcpUrl: access?.url ?? '', timeoutMs, signal: abort.signal })
            o = { text: out.text, sessionId: out.sessionId, costUsd: 0 }
          } else {
            out = await runAgent(entry.agent, {
              cwd, input, timeoutMs, mcpUrl: access?.url ?? '', hookUrl: access?.hookUrl ?? '', signal: abort.signal,
              args: (lastMessageFile, mcpConfigFile, settingsFile, codexHooks) =>cliArgs(entry.agent, { cwd, model: entry.model || '', resume, write, full, lastMessageFile, mcpConfigFile, settingsFile, codexHooks, mcpUrl: access?.url ?? '' }),
            })
            o = parseCliOutput(entry.agent, out.stdout, out.lastMessage)
            if (resume && /no conversation found|no rollout found|thread\/resume|session .* not found/i.test(`${o.error} ${out.stderr ?? ''}`)) {
              dropSession() // the saved session is gone: run this turn again from the brief
              round -= 1
              continue
            }
          }
          if (abort.signal.aborted) break
          if (o.error) cliError = String(o.error).slice(0, 300)
          if (o.costUsd > 0 || o.tokens > 0) store.append('task.spend', { id: task.id, usd: o.costUsd || 0, ...(o.tokens ? { tokens: o.tokens } : {}), staffId: id }, id)
          if (o.sessionId && o.sessionId !== resume && entry.agent !== 'text') {
            resume = o.sessionId
            const sessions = { ...(store.state.staff[id]?.cliSessions ?? {}), [task.id]: `${entry.agent}:${resume}` }
            store.append('staff.updated', { id, cliSessions: sessions }, 'system')
          }
          parsed = parseResult(o.text)
            if (!parsed && handedOff(task.id, id)) break // it used terrarium_hand_off: nothing left to apply
            if (!parsed && !resume) break // nothing to re-ask without a session
          input = 'Your last message had no valid result block. Reply with only the fenced JSON block described earlier.'
        }
        if (abort.signal.aborted) throw new Error('stopped')
        if (!parsed && !handedOff(task.id, id)) throw new Error(`no result from ${entry.agent}: ${cliError || (out?.stderr || '').trim().slice(-300) || 'no output'}`)
        if (parsed) applyResult(id, task.id, parsed, staff.role)
        if (store.state.staff[id]?.runError) store.append('staff.updated', { id, runError: '' }, 'system')
      } catch (e) {
        const t = store.state.tasks[task.id]
        if (abort.signal.aborted) {
          // STOP: keep it theirs so they resume the same session after Resume
          if (t?.assignee === id && t.status === 'in_progress') store.append('task.updated', { id: task.id, patch: { status: 'ready' } }, 'system')
        } else {
          fail(id, e)
          if (t?.assignee === id && t.status === 'in_progress') store.append('task.updated', { id: task.id, patch: { status: 'ready', assignee: null } }, 'system')
        }
      } finally {
        running.delete(id)
        access?.revoke()
        busy.delete(id)
        if (!Object.values(store.state.tasks).some((t) => t.assignee === id && t.status === 'in_progress')) {
          if (store.state.staff[id]) store.append('staff.updated', { id, status: 'idle' }, id)
        }
        schedule()
      }
    })()
  }

  // What a CLI agent's result block means for the office, done with the same events the tools use.
  // True once the agent no longer holds the task in progress (it handed off or asked through the tools).
  function handedOff(taskId, staffId) {
    const t = store.state.tasks[taskId]
    return !t || t.assignee !== staffId || t.status !== 'in_progress'
  }

  function applyResult(staffId, taskId, r, role) {
    const t = store.state.tasks[taskId]
    if (!t) return
    if (handedOff(taskId, staffId)) return // already done through terrarium_hand_off / terrarium_ask
    for (const i of r.checked) {
      if (t.requirements[i] && !t.requirements[i].done) store.append('task.checked', { id: taskId, index: i, done: true, evidence: r.evidence }, staffId)
    }
    if (r.result === 'needs_user') {
      store.append('inbox.added', { id: store.nextId('I'), kind: 'question', taskId, from: staffId, text: r.question || r.note || `${taskId} needs your decision`, options: r.options, answer: null, createdAt: Date.now() }, staffId)
      store.append('task.updated', { id: taskId, patch: { status: 'needs_user' } }, staffId)
      return
    }
    store.append('task.handed_off', { id: taskId, from: role, result: r.result, note: r.note, report: r.report, evidence: r.evidence }, staffId)
  }

  // STOP (SPEC §6.4): CLI / ACP runs are killed; native sessions get their current turn cancelled.
  /** Interrupt one person's current turn (stall, pre-empt): CLI runs are killed, native turns cancelled. */
  function interrupt(staffId) {
    running.get(staffId)?.abort()
    const sessionId = store.state.staff[staffId]?.sessionId
    if (sessionId && busy.has(staffId) && controller?.cancel) {
      try { controller.cancel({ sessionId }) } catch (e) { log(`terrarium runner: cancel ${staffId}: ${e.message}`) }
    }
  }

  function stopAll() {
    for (const ac of running.values()) ac.abort()
    for (const staffId of busy) {
      const sessionId = store.state.staff[staffId]?.sessionId
      if (sessionId && controller?.cancel) {
        try { controller.cancel({ sessionId }) } catch (e) { log(`terrarium runner: cancel ${staffId}: ${e.message}`) }
      }
    }
  }

  // Orders reach native staff now (or when their turn ends); CLI staff see them in their next brief.
  function deliverOrder(order) {
    if (!order || order.status !== 'open') return
    for (const staff of Object.values(store.state.staff)) {
      if (!(order.to === 'all' || order.to === staff.id || order.to === staff.role)) continue
      const route = routeOf(staff)
      if (!route || route.provider === 'agent' || staff.paused) continue
      const text = `Order ${order.id} from ${store.state.staff[order.by]?.name ?? order.by}: ${order.text}`
      if (busy.has(staff.id)) pending.set(staff.id, [...(pending.get(staff.id) ?? []), text])
      else send(staff.id, text)
    }
  }

  // Native sessions report no cost; dsh's token meter estimates the session's tokens, and the growth
  // over a turn is charged to the task they hold (SPEC §6.2: "dsh token meter otherwise", an estimate).
  const lastTokens = new Map()
  function meter(staffId, agent) {
    if (!tokenMeter?.measure || !agent?.session) return
    try {
      const total = Number(tokenMeter.measure(agent.session)?.totalTokens) || 0
      const prev = lastTokens.get(staffId) ?? total
      lastTokens.set(staffId, total)
      const task = Object.values(store.state.tasks).find((t) => t.assignee === staffId && t.status === 'in_progress')
        ?? Object.values(store.state.tasks).filter((t) => t.builtBy === staffId || t.assignee === staffId).sort((a, b) => b.updatedAt - a.updatedAt)[0]
      if (task && total > prev) store.append('task.spend', { id: task.id, usd: 0, tokens: total - prev, estimate: true, staffId }, 'system')
    } catch (e) { log(`terrarium runner: token meter: ${e.message}`) }
  }

  // Messages (SPEC §5.3 ask for help / escalate) reach native recipients like orders; CLI staff read them in their brief.
  function deliverMessage(m) {
    if (!m) return
    for (const staff of Object.values(store.state.staff)) {
      if (staff.id === m.from) continue
      const to = m.to === staff.id || m.to === 'all' || m.to === staff.role || (m.to === 'Advisor' && staff.role === 'Advisor')
      const route = routeOf(staff)
      if (!to || !route || route.provider === 'agent' || staff.paused) continue
      const text = `Message ${m.id} from ${store.state.staff[m.from]?.name ?? m.from}: ${m.text} (reply with terrarium_message to ${m.from})`
      if (busy.has(staff.id)) pending.set(staff.id, [...(pending.get(staff.id) ?? []), text])
      else send(staff.id, text)
    }
  }

  function reconcileSoon() { timers.setTimeout(() => { if (!disposed) api.reconcile('resumed') }, 0) }

  function schedule() {
    if (!timer && !disposed) timer = timers.setTimeout(tick, debounceMs)
  }

  const unsubscribe = store.subscribe((state, ev) => {
    if (DIGEST_TYPES.has(ev.type)) {
      const line = digestLine(state, ev)
      if (line) digest.push(line)
      if (digest.length > 40) digest = digest.slice(-40) // the Advisor reads the latest; full detail is on the board
    }
    if (ev.type === 'staff.updated' && 'model' in (ev.data ?? {})) models.delete(ev.data.id)
    if (ev.type === 'office.stop') stopAll()
    if (ev.type === 'task.claimed') for (const k of wakes.keys()) if (k.endsWith(`:${ev.data?.id}`)) wakes.delete(k)
    if (ev.type === 'office.resume') { wakes.clear(); reconcileSoon() }
    if (ev.type === 'order.added') deliverOrder(state.orders[ev.data?.id] ?? Object.values(state.orders).at(-1))
    if (ev.type === 'message.added') deliverMessage(state.messages[ev.data?.id] ?? Object.values(state.messages).at(-1))
    if (ev.type !== 'staff.seen') schedule()
  })

  const api = {
    tick,
    schedule,
    send,
    /** Start (or reuse) a staff member's session without giving them work: the chat the user opens. */
    async open(staffId) {
      const staff = store.state.staff[staffId]
      if (!staff) throw new Error(`no staff member ${staffId}`)
      if (routeOf(staff)?.provider === 'agent') {
        // a thin desk on the harness default model: it shows their work and relays what you say to them
        if (staff.deskSessionId) return staff.deskSessionId
        const made = await controller.create({ sessionId: `session-${randomUUID()}`, ...(store.state.office.projectDir ? { cwd: store.state.office.projectDir } : {}) })
        store.append('staff.updated', { id: staffId, deskSessionId: made.sessionId }, 'system')
        try { await controller.rename({ sessionId: made.sessionId, title: `Terrarium · ${staff.name} desk (${staff.role})` }) } catch { /* cosmetic */ }
        await outside(() => controller.prompt({
          requestId: `terrarium-${randomUUID()}`, sessionId: made.sessionId, mode: 'queue',
          content: [{ type: 'text', text: `You are the desk for ${staff.name} (${staffId}), a ${staff.role} who runs as an outside CLI agent and cannot chat here. When the user asks about their work, answer from terrarium_overview and terrarium_read_long (pass staffId ${staffId}). When the user wants to tell them something, pass it on with terrarium_message to ${staffId} (staffId ${staffId}); they read it at the start of their next run. Never do their work yourself. Say hello in one line.` }],
        }, AbortSignal.timeout(30_000)))
        return made.sessionId
      }
      const had = Boolean(staff.sessionId)
      const sessionId = await ensureSession(staff)
      if (!had) await send(staffId, staff.role === 'Advisor' ? 'Say hello to the user and give a short status from terrarium_overview.' : 'Wait for work.', { intro: true })
      return sessionId
    },
    busy,
    interrupt,
    /**
     * After a restart (SPEC §3.2): work that was in progress is picked up again. CLI / ACP runs died with
     * the old process, so their task returns to the same person (who resumes their session); native
     * agents are told to continue in their own session.
     */
    reconcile(why = 'restarted') {
      for (const t of Object.values(store.state.tasks)) {
        if (t.status !== 'in_progress' || !t.assignee) continue
        const staff = store.state.staff[t.assignee]
        const route = staff && routeOf(staff)
        if (!route) continue
        if (route.provider === 'agent') store.append('task.updated', { id: t.id, patch: { status: 'ready' } }, 'system')
        // a stopped office says nothing now: Resume runs this again and tells them then
        else if (!store.state.office.stopped) send(staff.id, `${why === 'resumed' ? 'The office resumed' : 'Terrarium restarted'}. Continue ${t.id} "${t.title}" where you left off (terrarium_read_long ${t.id} has the record), or hand it off.`)
      }
      schedule()
    },
    /**
     * Advisor routines, called by the supervisor: a daily stand-up, a goal re-check every 10 finished
     * tasks, and a fresh session (context rotation) after many prompts.
     */
    routines(now = Date.now(), memo = {}) {
      const s = store.state
      const adv = Object.values(s.staff).find((x) => x.role === 'Advisor' && !x.paused && routeOf(x) && routeOf(x).provider !== 'agent')
      if (!adv || s.office.stopped || busy.has(adv.id)) return memo
      if ((sent.get(adv.id) ?? 0) >= rotateAfter && adv.sessionId) {
        const last = s.standups.at(-1)
        store.append('staff.updated', { id: adv.id, sessionId: null }, 'system')
        sent.set(adv.id, 0)
        // what the user and the Advisor said lately: messages both ways and the user's Inbox answers
        const said = [
          ...Object.values(s.messages).filter((m) => m.to === 'user' || m.from === 'user' || (m.to === 'Advisor' && m.from === 'user')).map((m) => ({ ts: m.createdAt, line: `${m.from === 'user' ? 'User' : 'You'}: ${m.text}` })),
          ...Object.values(s.inbox).filter((i) => i.answer !== null && i.answeredAt).map((i) => ({ ts: i.answeredAt, line: `User answered "${String(i.text).slice(0, 120)}": ${i.answer}` })),
        ].sort((a, b) => a.ts - b.ts).slice(-12).map((x) => `- ${String(x.line).slice(0, 300)}`)
        send(adv.id, [
          'You are taking over as Advisor in a fresh session (the previous one grew long). Start from terrarium_overview.',
          last ? `Last stand-up: ${last.text}` : '',
          s.goal ? `Goal: ${s.goal.title}` : '',
          said.length ? `Your recent conversation with the user:\n${said.join('\n')}` : '',
        ].filter(Boolean).join('\n'), { intro: true })
        return memo
      }
      const today = new Date(now).toISOString().slice(0, 10)
      const active = Object.values(s.tasks).some((t) => t.updatedAt && new Date(t.updatedAt).toISOString().slice(0, 10) === today)
      const postedToday = s.standups.some((u) => new Date(u.ts).toISOString().slice(0, 10) === today)
      if (active && !postedToday && memo.standupAsked !== today) {
        memo.standupAsked = today
        send(adv.id, 'Post today\'s stand-up with terrarium_standup: done, in progress, blocked (and why), spend, and what you need from the user.')
        return memo
      }
      const done = Object.values(s.tasks).filter((t) => t.status === 'done').length + Object.values(s.archived).filter((t) => t.status === 'done').length
      if (memo.doneAtCheck === undefined) memo.doneAtCheck = done
      if (s.goal && done - memo.doneAtCheck >= 10) {
        memo.doneAtCheck = done
        send(adv.id, `Goal check: ${done} tasks are done. Re-check the plan against the goal "${s.goal.title}": anything missing, anything no longer needed, priorities still right? Adjust with terrarium_create_task / terrarium_update_task / terrarium_set_goal.`)
      }
      return memo
    },
    dispose() {
      disposed = true
      unsubscribe()
      if (timer) timers.clearTimeout(timer)
      if (retryTimer) timers.clearTimeout(retryTimer)
    },
  }
  return api
}

/**
 * Ops that register Terrarium's runnable Models entries as llm-pi-ai providers and remove ones it
 * registered before that are gone. `ports` maps local entry names to the port their engine is on.
 */
export function providerOps(profiles, registered, ports = {}) {
  const ops = []
  const now = new Set()
  for (const p of profiles) {
    const value = providerConfig(p, ports[p.name])
    if (!value) continue
    const id = providerIdOf(p)
    now.add(id)
    ops.push({ op: 'set', path: ['providers', id], value })
  }
  for (const id of registered) if (!now.has(id)) ops.push({ op: 'unset', path: ['providers', id] })
  return { ops, ids: [...now] }
}
