import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { routeFor } from './rules.js'

export const SCHEMA = 1
// Forward migrations (SPEC §3.2): MIGRATIONS[n] turns a version-n snapshot state into version n+1.
// Events are never rewritten; the reducer accepts every older event shape.
export const MIGRATIONS = {}
export function migrate(state, from) {
  for (let v = from; v < SCHEMA; v++) {
    if (!MIGRATIONS[v]) throw new Error(`no migration from office schema ${v}`)
    state = MIGRATIONS[v](state)
  }
  return state
}
// Hot state keeps only the latest history lines per task; the full record lives in the
// task's long document (lib/docs.js), so state stays small however long a task runs.
export const HOT_HISTORY = 12
export const SUMMARY_MAX = 400
const DAY = 86_400_000

export function initialState() {
  return {
    office: { name: '', stopped: false, gate: 'on', dailyBudgetUsd: 10, fullAccess: true },
    goal: null,
    staff: {},
    roles: {},
    flows: [],
    tasks: {},
    // Done/cancelled tasks moved out of the hot state at snapshot time: just enough to
    // resolve dependencies and show a title. Full detail stays in the task's long doc.
    archived: {},
    inbox: {},
    notes: [],
    orders: {},
    messages: {},
    standups: [],
    health: null,
    seq: { T: 0, I: 0, N: 0, S: 0, O: 0, M: 0 },
    // money spent today (UTC day), from agents that report cost; compared with office.dailyBudgetUsd
    spend: { day: '', usd: 0 },
    rev: 0,
    corruptLines: 0,
  }
}

// Pure: works on a copy. The live store mutates in place instead (see openStore).
export function reduce(state, event) {
  const next = structuredClone(state)
  applyEvent(next, event)
  return next
}

// Inbox items stay short (at most 4 sentences, 500 characters); the detail belongs in the task record.
export const inboxText = (text) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  const sentences = t ? t.split(/(?<=[.!?])\s+/) : ['']
  const out = sentences.slice(0, 4).join(' ')
  return (out.length > 500 ? out.slice(0, 499) + '…' : out) + (sentences.length > 4 && out.length <= 500 ? ' …' : '')
}

const clip = (s, n = SUMMARY_MAX) => {
  s = String(s ?? '').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

function applyEvent(s, ev) {
  const data = ev.data ?? {}
  const { ts } = ev
  s.rev += 1
  switch (ev.type) {
    case 'office.set':
      Object.assign(s.office, data)
      break
    case 'office.stop':
      s.office.stopped = true
      break
    case 'office.resume':
      s.office.stopped = false
      break
    case 'goal.set':
      s.goal = data ?? null
      break
    case 'role.saved':
      s.roles[data.name] = data
      break
    case 'role.removed':
      delete s.roles[data.name]
      break
    case 'flows.saved':
      s.flows = data.flows ?? []
      break
    case 'staff.hired': {
      const id = idFor(s, data, 'S')
      s.staff[id] = { capacity: 1, reportsTo: null, paused: false, lastSeen: ts, ...data, id, status: 'idle' }
      break
    }
    case 'staff.updated': {
      const member = s.staff[data.id]
      if (member) Object.assign(member, { ...data, id: member.id })
      // a new model is a new start: the old model's error no longer applies
      if (member && 'model' in data && !('runError' in data)) { member.runError = ''; member.cliSessions = {} }
      if (member && 'paused' in data && !('status' in data)) member.status = data.paused ? 'off' : 'idle'
      break
    }
    case 'staff.seen': {
      const member = s.staff[data.id]
      if (!member) break
      member.lastSeen = ts
      if (data.status) member.status = data.status
      else if (member.status === 'away') member.status = Object.values(s.tasks).some((t) => t.assignee === member.id && t.status === 'in_progress') ? 'working' : 'idle'
      break
    }
    case 'staff.left':
      delete s.staff[data.id]
      for (const t of Object.values(s.tasks)) {
        if (t.assignee === data.id && (t.status === 'in_progress' || t.status === 'ready')) {
          stopClock(t, ts)
          t.status = 'ready'
          t.assignee = null
          if (t.builtBy === data.id) t.builtBy = null
          log(t, ev, `${data.id} left; task back in the queue`)
        }
      }
      break
    case 'task.created': {
      const id = idFor(s, data, 'T')
      s.tasks[id] = {
        title: '', description: '', requirements: [], priority: 2, role: '',
        assignee: null, builtBy: null, route: routeFor(data.role, s.flows), stage: 0,
        status: 'ready', dependsOn: [], scope: [], budgetMin: 45, startedAt: null, spentMin: 0,
        attempts: 0, progress: { done: '', left: '', tried: '' }, summary: '', history: [], competitors: 0,
        createdBy: ev.by, createdAt: ts, updatedAt: ts,
        ...data, id,
      }
      break
    }
    case 'task.updated': {
      const t = s.tasks[data.id]
      if (!t) break
      const { id, patch: explicit, ...rest } = data
      const patch = explicit ?? rest
      const keys = Object.keys(patch).filter(k => TASK_PATCH.includes(k))
      if ('status' in patch && patch.status !== 'in_progress' && t.status === 'in_progress') stopClock(t, ts)
      for (const k of keys) t[k] = k === 'summary' ? clip(patch[k]) : patch[k]
      // reopening a finished task (Reopen, revert-on-break, drag to Ready) starts its route again
      if (['ready', 'proposed', 'blocked'].includes(patch.status) && t.stage >= t.route.length) { t.stage = 0; if (!('assignee' in patch)) t.assignee = null }
      if (keys.length) log(t, ev, `updated ${keys.join(', ')}`)
      break
    }
    case 'task.claimed': {
      const t = s.tasks[data.id]
      if (!t) break
      t.assignee = data.staffId
      t.status = 'in_progress'
      t.startedAt = ts
      if (t.stage === 0) t.builtBy = data.staffId
      log(t, ev, `${data.staffId} took it`)
      break
    }
    case 'task.checked': {
      const t = s.tasks[data.id]
      const r = t?.requirements[data.index]
      if (!r) break
      r.done = data.done
      r.evidence = clip(data.evidence, 200) // brief layer; the full evidence goes to the long doc
      t.updatedAt = ts
      break
    }
    case 'task.commented': {
      const t = s.tasks[data.id]
      if (!t) break
      log(t, ev, `comment: ${clip(data.text, 300)}`)
      break
    }
    case 'task.progress': {
      const t = s.tasks[data.id]
      if (!t) break
      t.progress = { done: clip(data.done), left: clip(data.left), tried: clip(data.tried) }
      t.updatedAt = ts
      break
    }
    case 'task.handed_off': {
      const t = s.tasks[data.id]
      if (!t) break
      const { from, result, note = '' } = data
      stopClock(t, ts)
      if (result === 'done' || result === 'passed') {
        t.stage += 1
        t.assignee = null
        t.status = t.stage >= t.route.length ? 'done' : 'ready'
      } else if (result === 'failed') {
        t.attempts += 1
        t.stage = 0
        t.status = 'ready'
        t.assignee = t.builtBy
      } else if (result === 'blocked' || result === 'needs_user') {
        t.status = result
        t.assignee = null
      }
      // The summary is the brief layer: one short "where it stands" line for the next reader.
      t.summary = clip(data.summary || note)
      log(t, ev, clip(`${from}: ${result} — ${note}`, 300))
      break
    }
    case 'task.spend': {
      const usd = Number(data.usd) || 0
      const t = s.tasks[data.id]
      if (t) t.spentUsd = Math.round(((t.spentUsd ?? 0) + usd) * 10_000) / 10_000
      // tokens are an estimate (dsh token meter) for agents that report no cost
      if (t && data.tokens) t.spentTokens = (t.spentTokens ?? 0) + Math.max(0, Math.round(Number(data.tokens) || 0))
      if (t && data.estimate) t.spendEstimated = true // dsh token meter, not provider-reported (SPEC §6.2)
      // per person (SPEC §6.2 "per task, per person and per office per day")
      const who = s.staff[data.staffId ?? t?.assignee]
      if (who) {
        who.spentUsd = Math.round(((who.spentUsd ?? 0) + usd) * 10_000) / 10_000
        if (data.tokens) who.spentTokens = (who.spentTokens ?? 0) + Math.max(0, Math.round(Number(data.tokens) || 0))
      }
      const day = dayOf(ts)
      if (s.spend.day !== day) s.spend = { day, usd: 0 }
      s.spend.usd = Math.round((s.spend.usd + usd) * 10_000) / 10_000
      break
    }
    case 'inbox.added': {
      const id = idFor(s, data, 'I')
      s.inbox[id] = { options: [], answer: null, createdAt: ts, ...data, id, text: inboxText(data.text) }
      if (data.kind === 'question' && s.staff[data.from]) s.staff[data.from].status = 'waiting'
      break
    }
    case 'inbox.answered': {
      const item = s.inbox[data.id]
      if (!item) break
      item.answeredAt = ts
      if (s.staff[item.from]?.status === 'waiting') s.staff[item.from].status = Object.values(s.tasks).some((x) => x.assignee === item.from && x.status === 'in_progress') ? 'working' : 'idle'
      const t = s.tasks[item.taskId]
      const a = String(data.answer).trim().toLowerCase()
      // a free-text reply to a sign-off is a comment, not a decision: the item stays open
      if (item.kind === 'signoff' && t?.status === 'proposed' && a !== 'approve' && a !== 'reject') {
        log(t, ev, `comment: ${clip(data.answer, 200)}`)
        break
      }
      item.answer = data.answer
      // the daily cap question is about the office, not a task
      if (item.kind === 'budget' && !item.taskId) {
        const more = /^raise/.test(a) ? Number(/\$?(\d+(?:\.\d+)?)/.exec(a)?.[1] ?? 5) : 0
        if (more) s.office.dailyBudgetUsd = Math.round(((s.office.dailyBudgetUsd ?? 0) + more) * 100) / 100
        break
      }
      if (!t) break
      if (item.kind === 'budget') {
        const mins = /^\+?\s*(\d+)\s*min/.exec(a)
        if (mins) t.budgetMin += Number(mins[1])
        else if (a === 'stop') { stopClock(t, ts); t.status = 'blocked' }
        log(t, ev, `budget: ${clip(data.answer, 100)}`)
        break
      }
      if (item.kind === 'signoff' && t.status === 'proposed') {
        t.status = a === 'approve' ? 'ready' : 'cancelled'
        log(t, ev, a === 'approve' ? 'signed off' : `rejected: ${data.answer}`)
      } else if (t.status === 'needs_user') {
        t.status = a === 'cancel' ? 'cancelled' : 'ready'
        if (a === 'reassign') t.assignee = null
        if (a === 'retry' && item.from === 'system') t.attempts = 0 // the user chose another round: restart the ladder
        log(t, ev, `answered ${item.id}: ${clip(data.answer, 200)}`)
      }
      break
    }
    case 'note.added': {
      const id = idFor(s, data, 'N')
      // roles: optional list of roles allowed to read it (empty = everyone); scope: paths it is about
      s.notes.push({ id, section: data.section, text: clip(data.text, 300), roles: data.roles ?? [], scope: data.scope ?? [], by: ev.by, ts })
      break
    }
    case 'note.removed':
      s.notes = s.notes.filter((n) => n.id !== data.id)
      break
    case 'order.added': {
      const id = idFor(s, data, 'O')
      s.orders[id] = { id, to: data.to ?? 'all', text: clip(data.text, 500), by: ev.by, status: 'open', createdAt: ts }
      break
    }
    case 'message.added': {
      const id = idFor(s, data, 'M')
      s.messages[id] = { id, from: ev.by, to: data.to ?? 'all', text: clip(data.text, 1000), createdAt: ts, read: false }
      // keep the 200 newest: messages are conversation, the task records hold the work
      const ids = Object.keys(s.messages)
      if (ids.length > 200) for (const old of ids.slice(0, ids.length - 200)) delete s.messages[old]
      break
    }
    case 'message.read':
      if (s.messages[data.id]) s.messages[data.id].read = true
      break
    case 'order.done':
      if (s.orders[data.id]) s.orders[data.id].status = 'done'
      break
    case 'standup.added':
      s.standups.push({ id: `U-${s.rev}`, text: clip(data.text, 2000), by: ev.by, ts })
      if (s.standups.length > 30) s.standups.splice(0, s.standups.length - 30)
      break
    case 'competition.picked': {
      const t = s.tasks[data.id]
      if (!t) break
      t.winner = data.winner
      for (const e of Object.values(s.tasks)) {
        if (e.competitionOf !== t.id) continue
        if (e.id !== data.winner && e.status !== 'done') { stopClock(e, ts); e.status = 'cancelled' }
      }
      log(t, ev, `winner: ${data.winner}`)
      break
    }
    case 'health.checked':
      s.health = { services: data.services ?? {}, checkedAt: ts }
      break
    case 'tasks.archived':
      for (const id of data.ids ?? []) {
        const t = s.tasks[id]
        if (!t) continue
        s.archived[id] = { id, title: t.title, status: t.status, summary: t.summary, updatedAt: t.updatedAt, weight: Math.max(1, t.requirements.length) }
        delete s.tasks[id]
      }
      break
    // unknown types are ignored on purpose: newer builds may write events this one does not know
  }
}

const TASK_PATCH = ['title', 'description', 'priority', 'role', 'assignee', 'route', 'dependsOn', 'scope', 'budgetMin', 'budgetUsd', 'budgetTokens', 'requirements', 'status', 'summary', 'worktree', 'branch', 'merged', 'escalated', 'due', 'attachments', 'scopeOk']

function idFor(s, data, prefix) {
  const id = data.id ?? `${prefix}-${s.seq[prefix] + 1}`
  const m = /^([TISNOM])-(\d+)$/.exec(id)
  if (m && Number(m[2]) > s.seq[m[1]]) s.seq[m[1]] = Number(m[2])
  return id
}

// A task's clock runs while it is in progress; leaving that status banks the minutes in spentMin.
function stopClock(t, ts) {
  if (!t.startedAt) return
  t.spentMin = Math.round((t.spentMin + Math.max(0, ts - t.startedAt) / 60_000) * 10) / 10
  t.startedAt = null
}

export const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10)

function log(t, ev, text) {
  t.history.push({ ts: ev.ts, by: ev.by, text })
  if (t.history.length > HOT_HISTORY) t.history.splice(0, t.history.length - HOT_HISTORY)
  t.updatedAt = ev.ts
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp'
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

/**
 * Event-sourced store with snapshots.
 * Files: <file> (events since the last snapshot), <file>.snap.json (state at the snapshot),
 * <file>.archive/<n>.jsonl (older event segments, kept for audit, never read at start-up).
 * Start-up cost is snapshot load + replay of at most `snapshotEvery` events.
 */
export function openStore(file, { now = () => Date.now(), snapshotEvery = 500, archiveAfterMs = 7 * DAY } = {}) {
  const snapFile = file + '.snap.json'
  let state = initialState()
  let segment = 0
  let snapRev = -1 // no snapshot: replay every event
  if (existsSync(snapFile)) {
    try {
      const snap = JSON.parse(readFileSync(snapFile, 'utf8'))
      if (snap.v > SCHEMA) throw new Error(`office written by a newer Terrarium (schema ${snap.v}); update Terrarium`)
      if (snap.state) {
        const base = initialState()
        state = migrate({ ...base, ...snap.state, seq: { ...base.seq, ...snap.state.seq } }, snap.v ?? 1)
        for (const k of ['orders', 'messages']) state[k] ??= {}
        segment = snap.segment ?? 0
        snapRev = state.rev
      }
    } catch { /* a broken snapshot falls back to replaying the current segment only */ }
  }

  let sinceSnapshot = 0
  let needsNewline = false
  if (existsSync(file)) {
    const text = readFileSync(file, 'utf8')
    needsNewline = text.length > 0 && !text.endsWith('\n')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const ev = JSON.parse(line)
        if (typeof ev.type !== 'string') throw new Error('no type')
        // event ids are e<rev>; ones already folded into the snapshot are skipped
        if (snapRev >= 0 && Number(String(ev.id).slice(1)) <= snapRev) continue
        applyEvent(state, ev)
        sinceSnapshot += 1
      } catch {
        state.corruptLines += 1
      }
    }
  }

  const listeners = []

  const store = {
    get state() {
      return state
    },
    append(type, data, by) {
      const ev = { v: SCHEMA, id: `e${state.rev + 1}`, ts: now(), type, by, data }
      mkdirSync(dirname(file), { recursive: true })
      // a crash can leave a last line without '\n'; without this the next event would be glued onto it
      appendFileSync(file, (needsNewline ? '\n' : '') + JSON.stringify(ev) + '\n')
      needsNewline = false
      // In place: copying the whole office per event is O(size) and the dominant cost on long runs.
      applyEvent(state, ev)
      sinceSnapshot += 1
      for (const fn of [...listeners]) fn(state, ev)
      if (sinceSnapshot >= snapshotEvery) store.snapshot()
      return ev
    },
    nextId(prefix) {
      return `${prefix}-${state.seq[prefix] + 1}`
    },
    subscribe(fn) {
      listeners.push(fn)
      return () => {
        const i = listeners.indexOf(fn)
        if (i >= 0) listeners.splice(i, 1)
      }
    },
    /** Archive old finished tasks, write a snapshot, start a new event segment. */
    snapshot() {
      const cutoff = now() - archiveAfterMs
      const old = Object.values(state.tasks)
        .filter(t => (t.status === 'done' || t.status === 'cancelled') && t.updatedAt <= cutoff)
        .map(t => t.id)
      if (old.length) {
        // goes through append so the archive is itself an event (replayable, auditable);
        // sinceSnapshot is reset below, so this cannot recurse
        sinceSnapshot = -Infinity
        store.append('tasks.archived', { ids: old }, 'system')
      }
      mkdirSync(dirname(file), { recursive: true })
      segment += 1
      // snapshot first, then move the segment: a crash in between replays events already in the
      // snapshot, which is why snapshots record `rev` and replay skips events at or below it
      writeAtomic(snapFile, JSON.stringify({ v: SCHEMA, segment, state }))
      if (existsSync(file)) {
        const dir = file + '.archive'
        mkdirSync(dir, { recursive: true })
        renameSync(file, `${dir}/${String(segment).padStart(5, '0')}.jsonl`)
      }
      sinceSnapshot = 0
      needsNewline = false
    },
  }
  return store
}
