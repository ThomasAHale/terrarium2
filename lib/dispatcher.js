// Picking work, goal progress and board columns. Pure, imports ./rules.js only.
import { canTake, depsDone, scopesOverlap, stageRole } from './rules.js';

export function effectivePriority(task) {
  return task.stage > 0 ? Math.max(0, task.priority - 1) : task.priority;
}

export function candidates(state, staffId) {
  const staff = state.staff[staffId];
  if (!staff || state.office.stopped || staff.paused) return [];
  const tasks = Object.values(state.tasks);
  const busy = tasks
    .filter((t) => t.status === 'in_progress' && t.assignee !== staffId)
    .flatMap((t) => t.scope ?? []);
  const busyExcept = (group) => tasks
    .filter((t) => t.status === 'in_progress' && t.assignee !== staffId && t.competitionOf !== group && t.id !== group)
    .flatMap((t) => t.scope ?? []);
  // the scopes a ready task must wait for: in-progress work, except owners who allowed the overlap and
  // owners that are themselves waiting on this task (a scope deadlock: the waiting side goes first)
  const waitsOn = (t, id, seen = new Set()) => !seen.has(t.id) && (seen.add(t.id), (t.dependsOn ?? []).some((d) => d === id || (state.tasks[d] && waitsOn(state.tasks[d], id, seen))));
  const blockingScope = (task) => tasks
    .filter((t) => t.status === 'in_progress' && t.assignee !== staffId && !(task.scopeOk ?? []).includes(t.id) && !waitsOn(t, task.id))
    .flatMap((t) => t.scope ?? []);
  const dependents = {};
  for (const t of tasks) for (const d of t.dependsOn ?? []) dependents[d] = (dependents[d] ?? 0) + 1;
  const mine = (t) => t.assignee === staffId;
  // a later stage skips someone on the builder's model while a colleague who can take it runs another model
  const sameModelAsBuilder = (t) => {
    const builder = state.staff[t.builtBy];
    if (!t.stage || !builder?.model || staff.model !== builder.model || mine(t)) return false;
    return Object.values(state.staff).some((x) => x.id !== staffId && x.id !== t.builtBy && !x.paused && x.model && x.model !== builder.model && canTake(x, t, state.roles));
  };
  return tasks
    .filter((t) => t.status === 'ready' && (t.assignee == null || mine(t))
      && canTake(staff, t, state.roles) && depsDone(t, state.tasks, state.archived)
      && !sameModelAsBuilder(t)
      // competition entries share a scope on purpose: each works in its own worktree
      && !scopesOverlap(t.scope ?? [], t.competitionOf ? busyExcept(t.competitionOf) : blockingScope(t)))
    .sort((a, b) => Number(mine(b)) - Number(mine(a))
      || effectivePriority(a) - effectivePriority(b)
      || Number(overdue(b)) - Number(overdue(a))
      || (dependents[b.id] ?? 0) - (dependents[a.id] ?? 0)
      || (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

const overdue = (t, now = Date.now()) => Boolean(t.due) && t.due < now;

export function pickNext(state, staffId) {
  return candidates(state, staffId)[0] ?? null;
}

// Requirements weigh the task; a done task counts fully. Cancelled tasks are left out.
export function goalProgress(state) {
  if (!state.goal) return null;
  const out = { pct: 0, done: 0, inProgress: 0, blocked: 0, notStarted: 0, total: 0 };
  let got = 0, weight = 0;
  for (const id of state.goal.taskIds) {
    const t = state.tasks[id] ?? state.archived?.[id];
    if (!t || t.status === 'cancelled') continue;
    const reqs = t.requirements ?? [];
    const w = t.weight ?? Math.max(1, reqs.length); // archived stubs carry their weight
    const share = t.status === 'done' ? 1 : reqs.length ? reqs.filter((r) => r.done).length / reqs.length : 0;
    got += w * share;
    weight += w;
    out.total++;
    if (t.status === 'done') out.done++;
    else if (t.status === 'in_progress') out.inProgress++;
    else if (t.status === 'blocked' || t.status === 'needs_user') out.blocked++;
    else out.notStarted++;
  }
  out.pct = weight ? Math.round((100 * got) / weight) : 0;
  return out;
}

/** Minutes spent so far, including the running clock. */
export const spentNow = (task, now = Date.now()) => (task.spentMin ?? 0) + (task.startedAt ? Math.max(0, now - task.startedAt) / 60_000 : 0);
/** Fraction of the time budget used (0 when the task has no budget). */
// time, $ and token budgets (SPEC §5.1): the most-used one counts
export const budgetUsed = (task, now = Date.now()) => Math.max(
  task.budgetMin ? spentNow(task, now) / task.budgetMin : 0,
  task.budgetUsd ? (task.spentUsd ?? 0) / task.budgetUsd : 0,
  task.budgetTokens ? (task.spentTokens ?? 0) / task.budgetTokens : 0);
/** True when today's reported spend has reached the office's daily cap. */
export const dailyCapReached = (state, now = Date.now()) => {
  const cap = state.office?.dailyBudgetUsd;
  return Boolean(cap) && state.spend?.day === new Date(now).toISOString().slice(0, 10) && state.spend.usd >= cap;
};

export function column(task) {
  const { status } = task;
  if (status === 'done' || status === 'cancelled' || status === 'proposed') return status;
  if (status === 'blocked' || status === 'needs_user') return 'blocked';
  if (status === 'failed') return 'ready';
  const role = stageRole(task);
  if (role === 'Tester') return 'testing';
  if (role === 'Advisor' || role === 'Reviewer') return 'review';
  return status === 'in_progress' ? 'in_progress' : 'ready';
}
