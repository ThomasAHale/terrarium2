// Scope overlap, dependencies, permissions and escalation. Pure, node:* only.

const hasWild = (s) => /[*?]/.test(s);
const literalPrefix = (s) => s.split(/[*?]/)[0];
const isApp = (s) => s.startsWith('app:');

export function normScope(s) {
  return String(s).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

// '**/' matches zero or more directories, '**' any depth, '*' one segment, '?' one char.
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function pathOverlap(x, y) {
  const gx = hasWild(x), gy = hasWild(y);
  if (!gx && !gy) return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
  if (gx && gy) {
    const px = literalPrefix(x), py = literalPrefix(y);
    return px.startsWith(py) || py.startsWith(px); // unsure, so compare fixed bases
  }
  const [glob, lit] = gx ? [x, y] : [y, x];
  // a literal dir that contains the glob's fixed base also overlaps it
  const base = literalPrefix(glob).replace(/\/$/, '');
  return globToRegExp(glob).test(lit) || base === lit || base.startsWith(lit + '/');
}

export function scopesOverlap(a = [], b = []) {
  const xs = a.map(normScope), ys = b.map(normScope);
  return xs.some((x) => ys.some((y) => (isApp(x) || isApp(y) ? x === y : pathOverlap(x, y))));
}

// `archived` holds finished tasks moved out of the hot state (see store snapshot()).
export function depsDone(task, tasks, archived = {}) {
  return (task.dependsOn ?? []).every((id) => (tasks[id] ?? archived[id])?.status === 'done');
}

// True if making `id` depend on `dependsOn` would close a loop back to `id`.
export function wouldCycle(tasks, id, dependsOn) {
  const seen = new Set();
  const stack = [...dependsOn];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === id) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(tasks[cur]?.dependsOn ?? []));
  }
  return false;
}

// Default route per first-stage role (SPEC §5.3). The final Advisor stage may be taken by a Reviewer.
const ROUTES = {
  Coder: ['Coder', 'Tester', 'Advisor'],
  Builder: ['Builder', 'Tester', 'Advisor'],
  Researcher: ['Researcher', 'Advisor'],
  General: ['General', 'Advisor'],
  Tester: ['Tester', 'Advisor'],
  Reviewer: ['Reviewer', 'Advisor'],
};
// a custom role does its own stage, then the Advisor signs off (SPEC §4.2 "Users add their own")
const shipped = (role) => [...(ROUTES[role] ?? (role && role !== 'Advisor' && role !== 'Lead' ? [role, 'Advisor'] : ROUTES.Coder))];
/**
 * A new task's route. With Team-board flows (SPEC §8.1 "new hand-offs follow the new layout") it follows
 * the hand-off arrows from the task's role until the Advisor; a Reviewer right before the Advisor is folded
 * into the final Advisor stage, which a Reviewer may take. Without flows, the shipped routes.
 */
export function routeFor(role, flows) {
  if (!flows?.length || !role || role === 'Advisor' || role === 'Lead') return shipped(role);
  const route = [role];
  while (route.length < 8) {
    const next = flows.find((f) => f.kind === 'handoff' && f.from === route.at(-1) && !route.includes(f.to));
    if (!next || next.to === 'Advisor') break;
    route.push(next.to);
  }
  if (route.length > 1 && route.at(-1) === 'Reviewer') route.pop();
  route.push('Advisor');
  return route;
}

export function stageRole(task) {
  return task.route?.[task.stage] ?? null;
}

export function canTake(staff, task, roles) {
  const role = stageRole(task);
  if (!role) return false;
  if (task.stage > 0 && staff.id === task.builtBy) return false; // nobody tests or reviews own work
  if (staff.role === role) return true;
  // Can take (SPEC §4.2): a role may take any stage whose role does the same kind of work (build, test, review…)
  const kinds = (r) => roles?.[r]?.canTake ?? [];
  if (kinds(staff.role).some((k) => kinds(role).includes(k)) && (role !== 'Advisor' || kinds(staff.role).includes('review'))) return true;
  if (role === 'Advisor' && staff.role === 'Reviewer') return true;
  return staff.role === 'General' && role !== 'Advisor';
}

// Claude Code / Codex names, and dsh's native fs tools (write, edit, apply_patch)
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write', 'edit', 'apply_patch']);

/**
 * Scope check for one file write. `base` is the folder the task works in (worktree or project).
 * Returns null when allowed, else the reason. A task with no scope is not restricted.
 */
export function scopeViolation(task, filePath, base) {
  if (!task?.scope?.length || !filePath) return null;
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const f = norm(filePath), b = base ? norm(base) : '';
  // outside the task's folder entirely, or inside it but outside the scope
  if (b && !(f === b || f.startsWith(b + '/'))) return `${filePath} is outside this task's folder (${base}).`;
  const rel = b ? f.slice(b.length + 1) : f;
  return scopesOverlap([rel], task.scope.filter((s) => !/^app:/i.test(s)))
    ? null
    : `${rel} is outside ${task.id}'s scope (${task.scope.join(', ')}). Ask for the scope to be widened instead.`;
}

export const isWriteTool = (name) => WRITE_TOOLS.has(name);

/** The files one write-tool call touches: file_path / notebook_path, or every file named in a patch. */
export function writtenFiles(args) {
  const direct = args?.file_path ?? args?.notebook_path ?? args?.path;
  if (direct) return [String(direct)];
  // Codex's apply_patch hook carries the patch text in `command` (a string, or ["apply_patch", patch])
  const cmd = Array.isArray(args?.command) ? args.command.join('\n') : args?.command
  const patch = String(args?.patch ?? args?.input ?? cmd ?? '');
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
}

export function inUseScopes(state) {
  return Object.values(state.tasks).filter((t) => t.status === 'in_progress').map((t) => t.scope ?? []);
}

export function escalation(attempts) {
  if (attempts <= 1) return 'retry';
  if (attempts === 2) return 'stronger';
  if (attempts === 3) return 'advisor';
  return 'user';
}

export function canEditRequirements(by, state) {
  if (by === 'user') return true;
  const s = Object.hasOwn(state.staff, by) ? state.staff[by] : null;
  return !!s && (s.role === 'Advisor' || s.role === 'Lead');
}
