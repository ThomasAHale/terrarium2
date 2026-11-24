# Terrarium skeleton — module contracts

Plain ESM JavaScript (no build step, no TypeScript), Node 24. Tests use `node:test` + `node:assert/strict`, run with `node --test test/`. No new npm dependencies. Pure modules (`store`, `rules`, `dispatcher`, `models`, `brief`) import only `node:*`. Spec: `SPEC.md`.

```
package.json          dsh bundle + client declaration
cordis.patch.yml      plugin entries
lib/index.js          empty apply(); client loader row
lib/store.js          event log + reducer
lib/rules.js          scope overlap, deps, permissions, escalation
lib/dispatcher.js     pick next task, goal progress, board columns
lib/models.js         local model profiles, settings, engine process
lib/brief.js          task brief text for agents
lib/api.js            loopback HTTP JSON API
lib/host.js           cordis plugin: wires store + API + agent tools + supervisor
lib/client.js         dsh UI (pages, tab, office bar)
test/*.test.mjs
```

## 1. Store (`lib/store.js`)

Events are appended to a JSONL file; state is `events.reduce(reduce, initialState())`.

```js
export const SCHEMA = 1;
export function initialState(): State
export function reduce(state: State, event: Event): State   // pure, returns new state (structuredClone is fine), unknown types ignored
export function openStore(file: string, { now = () => Date.now() } = {}): Store
// Store: {
//   state,                       // current State (getter)
//   append(type, data, by): Event   // builds {v:SCHEMA,id:`e${seq}`,ts:now(),type,by,data}, appends one JSON line (appendFileSync, mkdir -p), reduces, notifies
//   nextId(prefix: 'T'|'I'|'N'|'S'): string   // from state.seq, e.g. 'T-12'; does NOT persist by itself (the event that uses it does)
//   subscribe(fn: (state, event) => void): () => void
// }
// openStore tolerates a missing file and skips corrupt lines (counts them in state.corruptLines).
```

`Event = { v, id, ts, type, by, data }`. `by` is a staff id, `'user'`, or `'system'`.

State:

```js
{
  office: { name: '', stopped: false, gate: 'on' /* on|off|over_budget */, dailyBudgetUsd: 10 },
  goal: null | { title, taskIds: [] },
  staff: { [id]: { id, name, role, engine, model, capacity: 1, reportsTo: null, status: 'idle' /* working|idle|waiting|away|off */, lastSeen: ts, paused: false } },
  roles: { [name]: { name, description, canTake: ['build'] /* stages */, permission: 'workspace-write', model: '', reportsTo: 'Advisor' } },
  flows: [ { from: roleName, to: roleName, kind: 'handoff' | 'loop', max: 3 } ],
  tasks: { [id]: Task },
  inbox: { [id]: { id, kind: 'question'|'signoff'|'budget', taskId, from, text, options: [], answer: null, createdAt } },
  notes: [ { id, section: 'commands'|'conventions'|'gotchas'|'decisions', text, by, ts } ],
  seq: { T: 0, I: 0, N: 0, S: 0 },
  corruptLines: 0
}
Task = {
  id, title, description: '', requirements: [ { text, done: false, evidence: '' } ],
  priority: 2 /* 0=P0 urgent .. 3=P3 low */, role: '', assignee: null, builtBy: null,
  route: ['Coder','Tester','Advisor'], stage: 0,   // route[stage] is the role that should act now
  status: 'ready' /* proposed|ready|in_progress|blocked|needs_user|done|failed|cancelled */,
  dependsOn: [], scope: [], budgetMin: 45, startedAt: null, spentMin: 0,
  attempts: 0, progress: { done: '', left: '', tried: '' },
  history: [ { ts, by, text } ], createdBy, createdAt, updatedAt
}
```

Event types and effect (reducer must handle all):

| type | data | effect |
|---|---|---|
| `office.set` | partial office | merge |
| `office.stop` / `office.resume` | — | `stopped` true/false |
| `goal.set` | `{title, taskIds}` or `null` | set/clear goal |
| `role.saved` | role | upsert by name |
| `flows.saved` | `{flows}` | replace |
| `staff.hired` | staff (id from `nextId('S')`) | add, status idle |
| `staff.updated` | `{id, ...patch}` | merge |
| `staff.left` | `{id}` | delete; their in-progress tasks → `ready`, assignee null, history line |
| `staff.seen` | `{id, status?}` | lastSeen = event.ts, optional status |
| `task.created` | task fields (id from `nextId('T')`) | add with defaults above; seq.T advanced |
| `task.updated` | `{id, patch}` | merge allowed fields (title, description, priority, role, assignee, route, dependsOn, scope, budgetMin, requirements, status) + history line |
| `task.claimed` | `{id, staffId}` | assignee=staffId, status `in_progress`, startedAt=ts; if stage 0 set builtBy=staffId |
| `task.checked` | `{id, index, done, evidence}` | update requirement |
| `task.progress` | `{id, done, left, tried}` | set progress |
| `task.handed_off` | `{id, from, result, note, evidence}` | see below |
| `inbox.added` | item (id from `nextId('I')`) | add |
| `inbox.answered` | `{id, answer}` | set answer; if the item has a taskId whose status is `needs_user`, set it back to `ready` |
| `note.added` | `{section, text}` (id from `nextId('N')`) | push |

`task.handed_off` results:
- `done` / `passed` → `stage += 1`, assignee null; if `stage >= route.length` → status `done`, else status `ready` (waits for `route[stage]`).
- `failed` → `attempts += 1`, `stage = 0`, status `ready`, assignee = `builtBy` (send back to the same person).
- `blocked` → status `blocked`; `needs_user` → status `needs_user`.
- Always append a history line `"<from>: <result> — <note>"`.

## 2. Rules (`lib/rules.js`)

```js
export function normScope(s: string): string            // lower-case, '\' → '/', trim, strip leading './'
export function scopesOverlap(a: string[], b: string[]): boolean
//   'app:X' entries overlap only with the same 'app:X' (case-insensitive).
//   Paths/globs overlap if equal, one is a prefix dir of the other, or either glob matches the other's literal path
//   (support '**', '*', '?'). When unsure, return true (safe side).
export function depsDone(task, tasks): boolean           // every dependsOn id exists and is 'done'
export function wouldCycle(tasks, id, dependsOn: string[]): boolean
export function stageRole(task): string | null           // task.route[task.stage] ?? null
export function canTake(staff, task): boolean            // staff.role === stageRole(task) || staff.role === 'General' (General may not take Advisor stage);
                                                          // never if stage > 0 and staff.id === task.builtBy (no testing/reviewing own work)
export function inUseScopes(state): string[][]           // scopes of tasks with status in_progress
export function escalation(attempts: number): 'retry' | 'stronger' | 'advisor' | 'user'
//   0-1 retry, 2 stronger, 3 advisor, >=4 user
export function canEditRequirements(by: string, state): boolean   // 'user', or staff whose role is Advisor or Lead
```

## 3. Dispatcher (`lib/dispatcher.js`)

```js
export function effectivePriority(task): number    // priority - 1 (min 0) when stage > 0 (waiting hand-offs jump one level)
export function candidates(state, staffId): Task[] // tasks a staff member could start now, best first:
//   status 'ready', not stopped office, staff not paused, canTake, depsDone, scope not overlapping any in_progress task (excluding their own),
//   assignee null or === staffId.
//   Sort: (1) assignee === staffId (send-backs/assigned) first, (2) effectivePriority asc, (3) number of tasks that depend on it desc,
//   (4) createdAt asc.
export function pickNext(state, staffId): Task | null
export function goalProgress(state): { pct, done, inProgress, blocked, notStarted, total }
//   over state.goal.taskIds; weight = max(1, requirements.length); a task's share = done ? 1 : checked/total requirements.
//   pct is an integer 0..100. No goal → null.
export function column(task): 'proposed'|'ready'|'in_progress'|'testing'|'review'|'blocked'|'done'|'cancelled'
//   in_progress/ready with stageRole Tester → 'testing'; stageRole Advisor|Reviewer → 'review'; blocked|needs_user → 'blocked';
//   failed → 'ready'.
```

## 4. Models (`lib/models.js`)

```js
export const ENGINES = {
  'llama.cpp': { args: ['--host','127.0.0.1','--port','{port}','-m','{file}'], health: '/health' },
  'vllm':      { cmd: 'vllm', args: ['serve','{file}','--port','{port}'], health: '/v1/models' },
  'ollama':    { cmd: 'ollama', args: ['serve'], health: '/api/tags', shared: true },
  'strata':    { args: ['--host','127.0.0.1','--port','{port}','-m','{file}'], health: '/health' },
  'custom':    { args: [], health: '/health' },
}
export function placeholders(flag: string): ('X'|'Y')[]   // standalone tokens only: split on whitespace and '=' ; 'X' and 'Y' exact, case-sensitive; unique, in order X,Y
export function validateSetting(s): string | null         // name + flag required; type 'toggle'|'variable'; variable needs ≥1 placeholder and a non-empty value for each
export function settingArgs(s): string[]                  // [] if !enabled; split flag on whitespace; replace standalone X/Y tokens (and the value part of 'k=X') with values
export function buildCommand(profile): { cmd, args }      // profile = { name, engine, bin, file, port, slots, context, settings: [] }
//   cmd = profile.bin || ENGINES[engine].cmd; args = engine template with {port}/{file} filled + settings in order. Never a shell string.
export function healthUrl(profile): string                // http://127.0.0.1:<port><health>
export function loadProfiles(file): Profile[]  / saveProfiles(file, profiles)   // JSON array; missing/corrupt → []
export function startEngine(profile, { spawn = child_process.spawn } = {}): { pid, stop() }  // spawn(cmd, args, { stdio: 'ignore', windowsHide: true }), no shell
export async function checkHealth(profile, { fetch = globalThis.fetch, timeoutMs = 2000 } = {}): boolean
```

## 5. Brief (`lib/brief.js`)

```js
export function brief(state, taskId, staffId): string
// Plain text an agent gets when it takes a task. Order (stable parts first for prompt caching):
// role description, handbook notes (max 15, newest first, prefer notes whose text mentions a scope path), then
// task id/title/priority/description, requirements as a checklist, scope, route + current stage, budget,
// progress notes, last history line (the hand-off note), and the hand-off instructions:
// "When finished call terrarium_hand_off with result done|passed|failed|blocked|needs_user ...".
```

## 6. HTTP API (`lib/api.js`)

```js
export function createApi({ store, profiles, port, onModelAction }): { close(), port }
```
- `http.createServer`, listen on `127.0.0.1:port` (port from config; default 47900).
- Reject requests whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` (403).
- CORS: echo `Access-Control-Allow-Origin` only for origins `http://127.0.0.1:*` / `http://localhost:*`; allow headers `content-type, x-terrarium`; answer `OPTIONS` 204.
- Every non-GET must carry header `x-terrarium: 1` (forces a CORS preflight), else 403. JSON bodies ≤ 256 KB.
- Routes (all JSON; errors `{error}` with 400/404):

| Method | Path | Does |
|---|---|---|
| GET | `/api/state` | `{ state, progress: goalProgress(state), columns: {taskId: column} }` |
| POST | `/api/tasks` | create task (user's tasks skip sign-off → status `ready`); validates title, priority 0-3, no dependency cycle |
| PATCH | `/api/tasks/:id` | `task.updated` (requirements edits allowed since `by` is `'user'`) |
| POST | `/api/inbox/:id/answer` | `{answer}` → `inbox.answered` |
| POST | `/api/stop`, `/api/resume` | office stop / resume |
| POST | `/api/staff` | hire `{name, role, engine, model}` |
| PATCH | `/api/staff/:id` | update (role, reportsTo, model, paused) |
| DELETE | `/api/staff/:id` | let go |
| PUT | `/api/flows` | `{flows}` |
| PUT | `/api/goal` | `{title, taskIds}` or `null` |
| GET | `/api/models` | `{ profiles }` |
| PUT | `/api/models` | `{ profiles }` (each setting validated) |
| POST | `/api/models/:name/:action` | action `start`/`stop`/`restart` → `onModelAction(name, action)` |

## 7. Host plugin (`lib/host.js`)

Cordis plugin, pattern copied from the user's `~/.dsh/plugins/dsh-amogus-plugins/lib/notes.js`:

```js
import z from '@deepseek-ai/schemastery'
export const name = 'terrarium'
export const inject = ['tools']
export const Config = z.object({ office: z.string().default('default'), port: z.number().default(47900), dataDir: z.string().default('') })
export async function apply(ctx, config)
```
- Data dir: `config.dataDir || join(process.env.DSH_HOME ?? ~/.dsh, 'terrarium')`; store file `<office>.jsonl`; profiles `models.json`.
- On first open with no roles, append `role.saved` for the shipped roles: Advisor, Lead, Coder, Builder, Tester, Reviewer, Researcher, General (short descriptions from SPEC §4.2), and default `flows.saved`.
- Start the API (`ctx.effect(() => { const api = createApi(...); return () => api.close() })`).
- Register model-facing tools with `defineTool` from `@deepseek-ai/dsh-tools` (same shape as notes.js). Every tool call stamps `staff.seen`.
  - `terrarium_join {name, role}` → hires (or re-uses by name) and returns staff id + role description.
  - `terrarium_next_task {staffId}` → `pickNext`, emits `task.claimed`, returns `brief()`; or "nothing for you now" / "office is stopped".
  - `terrarium_progress {taskId, done, left, tried}`.
  - `terrarium_check {taskId, index, done, evidence}`.
  - `terrarium_hand_off {taskId, staffId, result, note, evidence}`.
  - `terrarium_ask {taskId?, staffId, text, options?}` → inbox question; task → `needs_user`.
  - `terrarium_create_task {staffId, title, description?, requirements?, priority?, role?, dependsOn?, scope?}` → status `proposed` when gate is `on`, else `ready`; a `signoff` inbox item when proposed.
  - `terrarium_add_note {staffId, section, text}`.
- Supervisor: `setInterval` 60 s (cleared on dispose): staff with `lastSeen` older than 10 min and status working → `staff.updated {status:'away'}` and their in-progress tasks → `task.updated {status:'ready', assignee:null}`. Tasks whose `attempts` reach escalation `user` → `needs_user` + inbox question.
- Local engines started via `models.startEngine`, tracked in a Map, all stopped on dispose.

## 8. Client (`lib/client.js`)

Hand-written bundle in the module-loader shape (copy the wrapper from `~/.dsh/plugins/dsh-amogus-plugins/lib/client.js`): `window.__ModuleLoader__.load({ id: 'terrarium', factory: (require) => {...} })`. Available modules: `react`, `react/jsx-runtime` (`jsx`, `jsxs`), `@deepseek-ai/dsh-client-ui-primitives`. No JSX syntax (use `jsx()`), no imports.

- Data: poll `GET http://127.0.0.1:47900/api/state` every 2 s (`fetch`), writes with `x-terrarium: 1` + JSON.
- Registrations (each inside `ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register(...)))`):
  - Sidebar pages: `sidebar.panellist` `{name, id, order, label: () => text}` with an icon component `({size})`, plus `main` `{name:'main', key: id}` page component. IDs: `terrarium-board`, `terrarium-team`, `terrarium-inbox`, `terrarium-models`.
  - Desk tab: `conversation.view` `{name, id:'terrarium-desk', order: 60, label: () => 'Desk', inject: (sessionId) => ({ sessionId })}`.
  - Office bar: `shell.bottom` `{name:'shell.bottom', id:'terrarium-bar', order: 10}`.
- Look and content follow `mockups/index.html` exactly (A Board, B New task modal, C task detail as a side panel inside the Board page, D Team, E Inbox, F Desk, G Models, H Edit setting, I Office bar). One line per item; details behind Edit/More.
- `export inject = ['slots']`, `export apply(ctx)`.

## 9. Office store: efficiency, access and the two layers (added after the first build)

**Two layers.** Every task has a *brief layer* in office state and a *long layer* on disk.

| Layer | Where | Holds | Size |
|---|---|---|---|
| Brief | `state.tasks[id]` | title, requirements (evidence clipped to 200 chars), `summary` (one line, ≤ 400), `progress` lines (≤ 400 each), last 12 history lines | bounded per task |
| Long | `<dataDir>/docs/<office>/<id>.md` (`lib/docs.js`) | full description, every claim, progress `detail`, check with full evidence, each hand-off with the agent's `report` and `evidence` | unbounded, append-only, never loaded into state |

- `brief()` (≤ 6000 chars, notes trimmed first) is what an agent gets on `terrarium_next_task`. It ends by pointing at `terrarium_read_long`.
- `terrarium_read_long {staffId, taskId, outline?, section?, offset?}` pages the long doc (8000 chars per page). `outline` lists entry headings; `section` filters entries (e.g. `handed off`).
- `terrarium_hand_off` takes `note` (one line, becomes `summary`) and `report` (long layer only). `terrarium_progress` takes `detail` (long layer only).

**Access by role** (`lib/access.js`). Agent reads go through `view(state, actor)`, agent writes through `can(state, actor, action, task)`.

| Who | Sees tasks | Can |
|---|---|---|
| `user`, `system`, Advisor | everything | everything |
| Lead | own + whole team's (everyone who reports to them, transitively) | work own tasks, edit tasks and requirements in its area |
| Everyone else | own (assignee or builder) and ready work it could take: full. Dependencies/dependents of own work: stub (id, title, status, priority, summary). Nothing else. | work own tasks, claim fitting work, create (proposed) tasks, add notes |

- `view()` also hides other staff's details (name, role, status only), other people's inbox items, other roles' descriptions, and notes whose `roles` list excludes the actor.
- `read_long` needs full access; a stub never unlocks the long doc. Archived tasks' records are managers-only.
- Notes accept `roles` (who may read) and `scope` (paths it is about; briefs for those paths show it first).

**Efficiency.**
- The live store mutates state in place (no whole-office copy per event); `reduce()` stays pure for tests.
- `state.rev` counts events. `GET /api/state?rev=<n>` answers 204 with no body when unchanged; the UI poller uses it.
- `snapshot()` (automatic every 500 events): archives done/cancelled tasks older than 7 days into `state.archived` (id, title, status, summary, weight), writes `<file>.snap.json` atomically, rotates the event segment to `<file>.archive/NNNNN.jsonl`. Start-up = snapshot + at most 500 events. Archived tasks still satisfy dependencies and count toward goal progress.
- Heartbeats (`staff.seen`) are written at most once a minute per agent.
- Hand-off notes in history are clipped to 300 chars; notes to 300.

**New store behaviour.** Answering a `signoff` inbox item with `approve` makes the proposed task `ready`, anything else cancels it. Answering a `needs_user` question with `cancel` cancels the task, `reassign` clears the assignee, anything else returns it to `ready`.

**New tools.** `terrarium_overview {staffId}` (one line per visible open task + staff statuses), `terrarium_update_task` and `terrarium_set_goal` (managers only). `terrarium_progress` and `terrarium_check` now take `staffId` and only the assignee (or a manager) may use them.

**New API route.** `GET /api/tasks/:id/long?offset=&section=` (the UI task panel's "Full record").

## 10. Audit fixes (after the first install)

- **Routes follow the role** (`rules.routeFor`): Coder → Tester → Advisor, Builder → Tester → Advisor, Researcher → Advisor, General → Advisor, Tester → Advisor, Reviewer → Advisor. `route` and `assignee` are accepted on create. A Reviewer may take the final Advisor stage.
- **The user can act as a stage**: `POST /api/tasks/:id/handoff {result: done|passed|failed, note}`. The task panel has Pass stage / Sign off, Send back, Assign, Cancel / Reopen.
- **Office settings**: `PATCH /api/office {gate, name, dailyBudgetUsd}`; the Inbox header sets the sign-off gate. The Board banner sets or hides the goal (`PUT /api/goal`).
- **Sign-off replies**: only `approve` / `reject` decide; any other answer is logged as a comment and the item stays open. Answering a system escalation with `retry` resets `attempts`.
- **Escalations** are de-duplicated against open inbox items (survives restarts). **Capacity**: `terrarium_next_task` refuses a second task while one is in progress and returns the current brief.
- `reportsTo` is always a staff id (new staff report to the first Advisor, if any). `staff.left` also frees sent-back (`ready`) tasks assigned to them.
- **CORS**: only `dsh-app://app` by default; extra origins (e.g. the web profile's) via the host config `webOrigins`.
- **Models** entries have `kind: local | api | agent` (missing = local), validated by `models.validateProfile`. API entries store `apiKeyEnv` (an env var name), never a key; keys in the payload are refused. Only local entries start/stop; a blank port gets a free one at start; start errors come back as 400 with the real message. Deleting = saving the list without the entry.
- Inbox answers about a task are written into that task's long record.
- **API keys from the UI**: `POST /api/secrets {name, value}` (name must match `models.KEY_ENV`: ends in `_KEY` / `_TOKEN`) → `host.setUserEnv`: sets `process.env[name]` and, on Windows, saves a user environment variable via PowerShell with the value on stdin and the name in the child's env (never on a command line). Elsewhere it lasts for the run. `GET /api/secrets?names=A_KEY,B_KEY` → `{ set: { A_KEY: true } }`; values are never returned or written to Terrarium files.

## 11. Runner: staff run as real agents (`lib/runner.js`)

- Starts when dsh's `sessionController` service is present (`ctx.inject(['sessionController'])`); the office still works without it.
- **Own session per staff member**: `sessionController.create({ sessionId, cwd: office.projectDir })`, renamed `Terrarium · <name> (<role>)`, then `selectModel({ provider, model })` from the staff card's model (`"provider/model"`; empty = harness default). The id is stored on the staff record (`sessionId`), so the session survives restarts and is the person's chat.
- **Wake on events, no polling**: store events (debounced 400 ms) run one pass; every unpaused staff member with a model, no task in progress, no turn running, and work `pickNext` would give them gets one prompt: "Work is waiting… call terrarium_next_task". The first prompt also carries their introduction (who they are, their staff id, their role description, how to work).
- **Busy until idle**: a staff member is busy from the prompt until `agent.whenIdle()`; then they are nudged (at most 2 per task) if they still hold an in-progress task without handing off.
- **Advisor**: the same, plus a batched "Office update" of hand-offs, new tasks, inbox answers, departures and stop/resume whenever it is idle. The user talks to it in its session (Board → 💬 Advisor hires one on the default model if there is none).
- **Errors** (no workspace, unknown model…) are written to the staff card as `runError` and shown in the Team inspector.
- **Models become runnable**: API entries and running local engines are registered as `llm-pi-ai` providers `tr-<name>` through dsh's `settings.mutate` (the same path as Settings → Models). Ids it registered are kept in `providers.json` and removed again when the entry is deleted or the engine stops. Keys come from the entry's `apiKeyEnv`. Agent entries (Claude Code, Codex, ACP) are not models and are not yet runnable as staff.
- API: `GET /api/catalog` (dsh `modelCatalog()`), `POST /api/staff/:id/open` → `{sessionId}`, `PATCH /api/office {projectDir}`.
- UI: staff Model is a dropdown of the catalog; Team inspector and node menu have **Open chat** (opens via `uiWorkspace.openSession` when available); Board has **💬 Advisor**; Team header sets the project folder; the Desk tab shows the staff member whose session it is in.

## 12. Claude Code / Codex staff and per-task worktrees

**Worktrees (`lib/git.js`)**
- Set the office's project folder (Team → 📁). When it is a git repository, every task whose route does not start with Builder or Researcher gets a worktree on branch `terrarium/<task>` under `office.worktreeRoot` (default `<drive>:\tw\<repo>`, short to avoid Windows long-path failures; `core.longpaths` is turned on). Builder/Researcher work stays in the project folder (binary assets cannot merge; scope claims protect them).
- The worktree is created on first claim, recorded on the task (`worktree`, `branch`), named in every brief ("Work in: …"), and reused by the tester, reviewer and any later builder.
- **Merge queue**, one task at a time, when a task reaches Done: commit leftovers → rebase onto the project's current branch → run `office.checkCommand` (Team → ✓, e.g. `npm test`) in the worktree → fast-forward → remove the worktree and branch. A rebase conflict (with the conflicting files), a failed check (with the output tail) or a failed fast-forward hands the task back to its builder (`from: "Merge queue"`). Git is always called with argument lists; only the check command runs through a shell.

**CLI staff (`lib/agents.js`, runner)**
- Models → Add → Agent, then pick it as a staff member's model ("Agents (CLI)" group, value `agent/<entry name>`). Claude Code and Codex are supported; ACP entries are not yet runnable.
- On Windows the npm `.cmd` shim is resolved to its real target (Claude Code's native `claude.exe`, or `node codex.js`) and started without a shell. The prompt goes on stdin.
- Terrarium claims the task for them, prepares its folder, and runs one headless turn: `claude -p --output-format json --permission-mode acceptEdits|plan [--resume id] --add-dir <dir>` or `codex exec --json -o <file> -s workspace-write|read-only -C <dir> -` (`codex exec … resume <id> -` for follow-ups). Write access follows the role's permission.
- CLI agents cannot call tools yet, so they end with a fenced JSON block `{result, note, report, evidence, checked, question, options}`. Terrarium ticks the checked requirements and hands off (or raises an Inbox question for `needs_user`). A missing block is re-asked once in the same session.
- The CLI session id is stored per staff member per task (`cliSessions`), so a send-back resumes the same conversation.
- A failed run (not installed, not signed in, no result) puts the task back in the queue and the error on the card; that staff member is skipped until you edit them or press Retry.

## 13. Budgets, MCP server, hook bridge, remote access

**Budgets** (plain code in the supervisor; no model calls)
- A task's clock runs while it is `in_progress` and banks into `spentMin` when it leaves that status. Agents that report cost (Claude Code's `total_cost_usd`) add `task.spend` events: `task.spentUsd` and `state.spend = { day, usd }` (UTC day).
- 80% of `budgetMin`: the agent is told to aim to hand off (once per task and budget). 100%: an Inbox `budget` item (+30 min / Split / Stop) and the agent is told to wrap up. Answers: `+N min` extends, `Stop` blocks the task, others are noted for the Advisor. Managers can extend with `terrarium_update_task budgetMin`.
- Daily cap (`office.dailyBudgetUsd`): once today's spend reaches it, the runner starts nothing new and the Inbox gets one "Raise by $5 / Wait" item.
- UI: a budget bar on cards (amber ≥ 80%, red ≥ 100%; hover for minutes and $), "$x / $cap today" on the office bar.

**MCP server** (`lib/mcp.js`, served at `POST /mcp/<token>`): the same `terrarium_*` tools over MCP Streamable HTTP (JSON-RPC, JSON responses). Verified with the official `@modelcontextprotocol/client` 2.2.0 shipped in DeepSeek Harness.
- Staff tokens (one per CLI run, revoked when it ends) act as that staff member: `staffId` is filled in and hidden; `terrarium_join` is hidden.
- The office token (`<dataDir>/mcp-token`, stable) is for your own sessions: Team → 🔌 Connect agent shows `claude mcp add --transport http terrarium <url>`; the agent then calls `terrarium_join`.
- Claude Code runs get `--mcp-config <file>` (token kept off the command line) and `--allowedTools mcp__terrarium`; Codex runs get `-c mcp_servers.terrarium.url=…`. CLI agents use the tools when available; the JSON result block remains the fallback and is ignored when they already handed off.
- Browsers are refused on `/mcp` (any `Origin` → 403).

**Hook bridge** (`lib/hook.mjs`, `POST /hook/<token>`)
- Claude Code runs get `--settings <file>` hooking `PreToolUse` (Write/Edit/MultiEdit/NotebookEdit) and `PostToolUse` (all) to `node lib/hook.mjs`; the URL with the run's token comes in `TERRARIUM_HOOK_URL` (environment, not command line).
- Every event is a heartbeat (≤ 1 per minute). A write outside the task's folder or scope is denied: the hook exits 2 and Claude Code shows the reason to the agent. If Terrarium is unreachable the hook allows (the diff check still applies).
- **Hand-off diff check** (every engine): when a builder hands off a task with a worktree and a scope, the files changed against the project's branch (committed and uncommitted, untracked included) must be inside the scope, or the task goes back to them with the list.

**Remote access** (for the phone app)
- `<dataDir>/remote-token` (created once). Requests with `Authorization: Bearer <token>` reach `/api/*` from any host, without the loopback/Origin/x-terrarium checks; a wrong token is 401; without a token the loopback-only rules are unchanged.
- The host listens on a non-loopback address only when `office.remoteBind` is set (Team → 📱 Phone; e.g. the PC's Tailscale IP, or `0.0.0.0`), from the next start. `GET /api/remote` returns the pairing details for the desktop UI.

## 14. Remaining features (contract for the final build)

State additions (store.js):
- `orders: { [id]: { id: 'O-n', to: staffId | roleName | 'all', text, by, status: 'open'|'done', createdAt } }`. Events `order.added {id?, to, text}`, `order.done {id}`. seq key `O`.
- `standups: [ { id, text, by, ts } ]` (newest last, keep 30). Event `standup.added { text }`.
- Task fields: `competitors` (number, 0 = none), `competitionOf` (id of the original task, on each entry), `winner` (on the original, task id). Event `competition.picked { id, winner }`.
- `notes` entries may be removed: event `note.removed { id }`.
- `health: { services: { sessionController, settings, agents }, checkedAt }` set by event `health.checked`.

API additions (api.js):
- `POST /api/orders {to, text}` → `{order}`; `POST /api/orders/:id/done`.
- `POST /api/tasks` accepts `competitors` (0–5).
- `POST /api/competitions/:id/pick {winner}`.
- `DELETE /api/notes/:id`.
- `GET /api/state` already returns everything above inside `state`.

Agent tools (host.js): `terrarium_order` (managers), `terrarium_standup` (Advisor), `terrarium_pick_winner` (managers).

UI (client.js) shows: orders (Team page: "Orders" list + "＋ Order" form; open orders also on the Desk tab), stand-ups (Inbox "Stand-ups" section shows `state.standups`, newest first), competition entries ("1 of 3" chip on cards; a pick question arrives in the Inbox as kind `pick` with the entry ids as options), health warnings (office bar: when `state.health.services.sessionController` is false, "Agents can't be started in this profile").

## 15. Spec gaps closed in the final pass (contract)

State / API additions:
- Task `due` (ms timestamp or null) and `attachments: [{ name, ref }]` (ref = URL or file path), accepted on `POST /api/tasks` and `PATCH /api/tasks/:id`. Overdue tasks sort first within their priority. `spentTokens` (estimate, from dsh's token meter for native sessions).
- Messages between people: `state.messages: { [id]: { id: 'M-n', from, to: staffId | role | 'Advisor' | 'all', text, createdAt, read: false } }`; `POST /api/messages { to, text }` (from the user); agents use `terrarium_message`.
- Roles: `PUT /api/roles/:name { description, canTake, permission, model, reportsTo }` (create or edit), `DELETE /api/roles/:name` (refused while staff hold it).
- Staff `capacity` (1–5) via `PATCH /api/staff/:id`.
- Office: `PATCH /api/office` also takes `providerLimit` (max staff running at once per provider, default 4).
- Local model profiles: `allowTogether` (boolean; may run alongside another local engine), `toolCalling` (true/false/undefined, set by the self-test).
- `GET /api/models/status` → `{ [name]: { running, healthy, port } }`; `POST /api/models/:name/selftest` → `{ toolCalling, detail }` (engine must be running).
- `POST /api/tasks/:id/procedure` → asks the Advisor to turn that finished task into a reusable procedure (handbook note or new role).
- `POST /api/webhook/github` (header `x-hub-signature-256`, secret in `<dataDir>/webhook-secret`): an opened issue becomes a task.
- `GET /api/state` now also carries `messages` to and from `user` (the ACP bridge listens for these); `lib/sdk.js` and `python/terrarium.py` wrap the same routes (`office.status`, `task.create`, `task.update`, `advisor.send`, `stop`, `resume`); `bin/terrarium-acp.mjs` is an ACP agent on stdio that talks to the Advisor.

## 16. Second audit (2026-11-24): where each closed gap lives

Runtime fixes:
- Reopened tasks restart their route (`task.updated` to ready/proposed/blocked on a finished task resets `stage`; store.js).
- New tasks without a route take their role's default; custom roles route `[role, Advisor]` (rules.js `routeFor`); with Team-board flows, routes follow the hand-off arrows (a Reviewer before the Advisor folds into the Advisor stage).
- Blank model = harness default for every staff member (`routeOf` in runner.js); no `selectModel` call then.
- Wake-ups for the same task are capped (`MAX_NUDGES`); `office.resume` re-runs `reconcile()`; staff whose agent is running are never marked away (`superviseActions(state, now, { live })`); a heartbeat clears `away`.
- Escalation runs the moment a send-back lands (host subscriber on `task.handed_off` failed). 3rd send-back: task `blocked` + message to the Advisor; 4th: `needs_user`.
- Local providers use `/v1`; Ollama listens on `OLLAMA_HOST=127.0.0.1:<port>` (default 11434), pulls its tag after start and is addressed by tag; vLLM serves `--served-model-name <profile name>`; custom engines take `args` (`{port} {file} {name}`) and `health` (path or URL).

Office and people:
- Roles: `canTake` (stage kinds) is enforced (`canTake(staff, task, roles)`); `fallbackModel`, `effort` (sent as `reasoningEffort`), `agentMode`; `POST /api/staff` without a model takes the role's model and fallback.
- Staff status `off` (paused / left as outside session), `waiting` (asked the user; back when answered). Per-person `spentUsd` / `spentTokens`.
- Tools: `terrarium_hire`, `terrarium_update_staff`, `terrarium_let_go`, `terrarium_leave`, `terrarium_preempt` (P0 pre-empts P2/P3), `terrarium_allow_scope` (task field `scopeOk`), `terrarium_edit_note`. `terrarium_hand_off` requires `note` (and `report` for failed / blocked / needs_user) and takes `to` (a named person).
- Dispatcher: scope waits skip owners that allowed the overlap and owners waiting on the task (deadlock); a later stage skips a person on the builder's model while a colleague on another model can take it.
- Budgets: `budgetUsd`, `budgetTokens` beside `budgetMin` (the most-used counts); 100% also messages the Advisor. Comments: `POST /api/tasks/:id/comments` → event `task.commented` (history + long record).
- Flows: `PUT /api/flows` posts an order to the Advisor describing the change; new tasks follow the flows.
- Competition losers: cancelled, worktree and branch removed (`removeWorktree`, git.js).
- Handbook tidy: duplicates merged; near-duplicates (≥ 60% shared words) proposed to the Advisor.
- Advisor rotation carries the last 12 user↔Advisor exchanges and the goal. CLI staff get a desk session (`deskSessionId`) that relays to them.
- Provider trouble: 429 / 5xx / timeouts back off 30 s → 60 s → 2 min, then the staff or role fallback model; with nothing available the task waits, retried every 5 min.

Agents, hooks, API:
- One activity stream (`activity()` in host.js) for hooks (`/hook/<token>[?staff=S-n]`), Oh My Pi and native dsh `tools/pre-execute`: heartbeat, `GET /api/activity`, writes denied outside the task's worktree or scope, the same tool + arguments 5× → nudge, 8× → interrupt + requeue.
- Claude Code hooks also on `SessionStart` and `Stop`; shipped configs in `hooks/` (Claude Code, Codex, Oh My Pi).
- Native sessions get their role's permission preset (`permissionPresets.set`).
- Local models whose self-test says no tool calling work text-in, JSON-out through `runText` (one re-ask). The self-test runs when an engine starts and after a save.
- Engines follow the work (`autoEngines`, office `autoEngines` toggle): start when staff on them have work; another heavy engine swaps in only when the loaded one is idle or the other queue has waited 10 min.
- MCP tokens: staff token (`mcp-token`) with the staff tools only, acting only as people who joined through it and never joining as a manager; boss token (`mcp-boss-token`, `GET /api/mcp` → `bossUrl`) with every tool; run tokens of Advisors and Leads are boss tokens.
- GitHub webhook: opened / reopened pull requests become review tasks (route Reviewer → Advisor).
- MCP config import on first run (`lib/mcp-import.js`): Claude Code, project `.mcp.json` and Codex servers are offered in the Inbox (kind `mcp_import`) and written to dsh's MCP manager (entry `mcp`); secret env values become `${credential:NAME}`.
- `terrarium run "<goal>"` with an Advisor is a team run: the goal goes to the Advisor, the run follows the goal bar and prints a report (`--json`).
- All dsh calls go through `lib/dsh-compat.js`; peer dependencies are pinned to the installed build (cordis 4.1.0, schemastery 3.19.0, dsh-tools 0.2.2-rc.3). Snapshots from a newer schema are refused; older ones migrate through `MIGRATIONS`.

UI (client.js): description, depends-on picker, comments, competitors, engine abilities and permissions on the staff card, P0 count, proposed and cancelled cards, remote pairing (`terrarium.port` / `terrarium.token`), copying settings between profiles, the full roles editor, drawing hand-off and loop arrows on the Team board, `waiting` / `off` states, custom engine arguments and health check.
