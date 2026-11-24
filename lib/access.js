// Who may see and do what in the office. Every agent-facing read goes through view(),
// every agent-facing write through can(). The user and the system see and do everything.
import { canTake, canEditRequirements } from './rules.js'

const MANAGERS = new Set(['Advisor'])
const isBoss = (state, actor) => actor === 'user' || actor === 'system' || MANAGERS.has(state.staff[actor]?.role)
const isLead = (state, actor) => state.staff[actor]?.role === 'Lead'

/** Staff ids that report to `lead`, directly or through other staff. */
export function reportsOf(state, lead) {
  const out = new Set()
  let added = true
  while (added) {
    added = false
    for (const s of Object.values(state.staff)) {
      if (!out.has(s.id) && (s.reportsTo === lead || out.has(s.reportsTo))) { out.add(s.id); added = true }
    }
  }
  return out
}

/**
 * 'full'  : everything about the task, plus its long document
 * 'stub'  : id, title, status, priority, summary (enough to know it exists and where it stands)
 * 'none'  : invisible
 */
export function taskAccess(state, actor, task, ctx = accessContext(state, actor)) {
  if (ctx.boss) return 'full'
  if (!ctx.me) return 'none'
  if (task.assignee === actor || task.builtBy === actor) return 'full'
  if (ctx.team.has(task.assignee) || ctx.team.has(task.builtBy)) return 'full'
  if (task.status === 'ready' && canTake(ctx.me, task, state.roles)) return 'full' // work they could pick up
  // dependencies and dependents of their own work: they need to know where it stands, not the detail
  if (ctx.related.has(task.id) || task.dependsOn.some(id => ctx.mine.has(id))) return 'stub'
  return 'none'
}

/** Per-actor facts computed once, so view() stays linear in the number of tasks. */
export function accessContext(state, actor) {
  const me = state.staff[actor]
  const mine = new Set(), related = new Set()
  for (const t of Object.values(state.tasks)) {
    if (t.assignee === actor || t.builtBy === actor) {
      mine.add(t.id)
      for (const d of t.dependsOn) related.add(d)
    }
  }
  return { me, boss: isBoss(state, actor), team: isLead(state, actor) ? reportsOf(state, actor) : new Set(), mine, related }
}

export const stub = t => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, summary: t.summary ?? '' })

/** A message reaches a person directly, through their role, as the Advisor, or to everyone. */
export function messageFor(state, actor, m) {
  const me = state.staff[actor]
  return m.to === actor || m.to === 'all' || (me && (m.to === me.role || (m.to === 'Advisor' && me.role === 'Advisor')))
}

export function noteVisible(state, actor, note) {
  if (!note.roles?.length || isBoss(state, actor)) return true
  return note.roles.includes(state.staff[actor]?.role)
}

/** The slice of office state an actor may read. Bosses get the real state object (no copy). */
export function view(state, actor) {
  if (isBoss(state, actor)) return state
  const ctx = accessContext(state, actor)
  const tasks = {}
  for (const t of Object.values(state.tasks)) {
    const a = taskAccess(state, actor, t, ctx)
    if (a === 'full') tasks[t.id] = t
    else if (a === 'stub') tasks[t.id] = stub(t)
  }
  const staff = {}
  for (const s of Object.values(state.staff)) staff[s.id] = { id: s.id, name: s.name, role: s.role, status: s.status }
  const me = state.staff[actor]
  return {
    office: { name: state.office.name, stopped: state.office.stopped },
    goal: state.goal ? { title: state.goal.title } : null,
    staff,
    roles: me && state.roles[me.role] ? { [me.role]: state.roles[me.role] } : {},
    tasks,
    inbox: Object.fromEntries(Object.entries(state.inbox).filter(([, i]) => i.from === actor)),
    notes: state.notes.filter(n => noteVisible(state, actor, n)),
    messages: Object.fromEntries(Object.entries(state.messages ?? {}).filter(([, m]) => messageFor(state, actor, m) || m.from === actor)),
    orders: Object.fromEntries(Object.entries(state.orders ?? {}).filter(([, o]) => o.status === 'open' && (o.to === 'all' || o.to === actor || o.to === me?.role))),
    rev: state.rev,
  }
}

/**
 * Write permission. Actions:
 *   work (progress, check, hand_off, ask about a task) · claim · edit_requirements · edit_task
 *   create_task · add_note · manage_staff · set_flows · set_goal · answer_inbox · stop · read_long
 */
export function can(state, actor, action, task = null) {
  if (actor === 'user' || actor === 'system') return true
  const me = state.staff[actor]
  if (!me || me.paused) return false
  const boss = MANAGERS.has(me.role)
  switch (action) {
    case 'work': return !!task && (task.assignee === actor || boss)
    case 'claim': return !!task && canTake(me, task, state.roles)
    case 'edit_requirements': return canEditRequirements(actor, state) && (boss || taskAccess(state, actor, task) === 'full')
    case 'edit_task': return boss || (isLead(state, actor) && !!task && taskAccess(state, actor, task) === 'full')
    case 'create_task':
    case 'add_note': return true // agents may propose work and share lessons; the sign-off gate filters tasks
    case 'read_long': return !!task && taskAccess(state, actor, task) === 'full'
    case 'manage_staff':
    case 'set_flows':
    case 'set_goal':
    case 'answer_inbox':
    case 'stop': return boss
    default: return false
  }
}
