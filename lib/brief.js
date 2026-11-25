// Brief layer: the text an agent gets when it takes a task. Enough to start work and move
// on; the full process is in the task's long document (terrarium_read_long). Stable parts
// first (role, handbook) so provider prompt caches hit across tasks.
import { messageFor, noteVisible, stub } from './access.js'

const PRIORITY = ['P0 urgent', 'P1 high', 'P2 normal', 'P3 low']
const MAX_NOTES = 15
export const BRIEF_MAX = 6000 // chars (~1.5k tokens); notes are cut first when over
const DESC_MAX = 1200

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

export function brief(state, taskId, staffId, { maxChars = BRIEF_MAX, workdir = '', tools = true } = {}) {
  const task = state.tasks[taskId]
  if (!task) throw new Error(`unknown task: ${taskId}`)
  const role = state.roles[state.staff[staffId]?.role]

  // Notes this actor may read; ones about this task's scope first, newest first within each group.
  const scopes = (task.scope ?? []).map(s => s.toLowerCase())
  const about = n => scopes.some(s => n.text.toLowerCase().includes(s) || (n.scope ?? []).some(p => p.toLowerCase() === s))
  const readable = state.notes.filter(n => noteVisible(state, staffId, n)).reverse()
  let notes = [...readable.filter(about), ...readable.filter(n => !about(n))].slice(0, MAX_NOTES)

  const deps = (task.dependsOn ?? []).map(id => state.tasks[id] ?? state.archived?.[id]).filter(Boolean).map(stub)
  const route = task.route.map((r, i) => (i === task.stage ? `[${r}]` : r)).join(' > ')
  const desc = String(task.description ?? '')

  const head = role?.description ? [role.description, ''] : []
  const me = state.staff[staffId]
  const orders = Object.values(state.orders ?? {}).filter((o) => o.status === 'open' && (o.to === 'all' || o.to === staffId || o.to === me?.role))
  const inbox = Object.values(state.messages ?? {}).filter((m) => !m.read && m.from !== staffId && messageFor(state, staffId, m)).slice(-5)
  const body = [
    ...(orders.length ? ['ORDERS (follow these first)', ...orders.map((o) => `- ${o.id}: ${o.text}`), ''] : []),
    ...(inbox.length ? ['MESSAGES FOR YOU (reply with terrarium_message)', ...inbox.map((m) => `- ${m.id} from ${state.staff[m.from]?.name ?? m.from}: ${m.text}`), ''] : []),
    `TASK ${task.id}: ${task.title}`,
    `Priority: ${PRIORITY[task.priority] ?? PRIORITY[2]}`,
    ...(desc ? [`Description: ${clip(desc, DESC_MAX)}`] : []),
    'Requirements (index: text):',
    ...(task.requirements.length
      ? task.requirements.map((r, i) => `- ${i}: [${r.done ? 'x' : ' '}] ${r.text}`)
      : ['- (none)']),
    `Scope: ${task.scope?.length ? task.scope.join(', ') : 'none'}`,
    ...(workdir || task.worktree ? [`Work in: ${workdir || task.worktree}${task.branch ? ` (git worktree, branch ${task.branch}; commit your work there)` : ''}`] : []),
    `Route: ${route} (stage ${task.stage + 1} of ${task.route.length})`,
    ...(deps.length ? ['Depends on:', ...deps.map(d => `- ${d.id} ${d.title} (${d.status})${d.summary ? `: ${d.summary}` : ''}`)] : []),
    `Budget: ${task.budgetMin} min, spent ${task.spentMin} min${task.due ? `; due ${new Date(task.due).toISOString().slice(0, 16).replace('T', ' ')} UTC${task.due < Date.now() ? ' (OVERDUE)' : ''}` : ''}`,
    ...(task.attachments?.length ? ['Attachments:', ...task.attachments.map((a) => `- ${a.name}: ${a.ref}`)] : []),
    ...(task.summary ? [`Where it stands: ${task.summary}`] : []),
    `Progress: done: ${task.progress.done || '-'}; left: ${task.progress.left || '-'}; tried: ${task.progress.tried || '-'}`,
    `Last step: ${task.history.at(-1)?.text ?? '(none)'}`,
    // text-only models cannot call tools; they get the JSON result protocol instead (lib/agents.js)
    ...(tools ? [
      '',
      `Full record of everything done on this task so far: terrarium_read_long ${task.id} (read it before redoing work).`,
      'Tick requirements with terrarium_check (index from the list above), keep terrarium_progress current,',
      'and finish with terrarium_hand_off: result done|passed|failed|blocked|needs_user, a one-line note for the next person,',
      'and a report (what you did, decisions, files, commands, results) that goes into the full record.',
      'Use terrarium_ask for anything only the user can decide.',
    ] : []),
  ]

  const render = n => [...head, 'HANDBOOK', ...(n.length ? n.map(x => `- [${x.section}] ${x.text}`) : ['(none)']), '', ...body].join('\n')
  let text = render(notes)
  while (text.length > maxChars && notes.length) text = render((notes = notes.slice(0, -1)))
  return text
}
