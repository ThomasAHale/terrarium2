# Terrarium: a multi-agent office built on deepseek-harness

Status: **draft for review** · 2026-11-23 · base: deepseek-harness `dsh` (desktop 0.2.2-rc.3 installed; repo 0.2.3-alpha.2), ideas from Planetarium 1.3.1

## Status (2026-11-24)

Implemented as a DeepSeek Harness plugin in this folder (`lib/`, `bin/`, `python/`, `hooks/`, tests in `test/`); module contracts in `CONTRACTS.md` §1–§16. Every section of this spec is built. A full audit against this spec on 2026-11-24 found 53 gaps; all are closed (CONTRACTS §16 lists where each lives). Limits that remain:

- **Not run live end to end**: verified with `npm test`, real git, the real cordis / schemastery / dsh-tools packages extracted from the installed app, the official MCP client (staff and boss tokens), and a UI render harness; not yet with real models, the real Claude Code / Codex / ACP CLIs (that uses the user's accounts) or inside a running DeepSeek Harness window after the latest changes.
- **Checked against real dsh / agent code (not a live session)**: the native scope guard denies writes inside dsh's real tool pipeline; the UI bridge runs on dsh's real connection service (owner-only); read-only roles set the sandbox mode (dsh ships no read-only preset); the user's default model is restored after each staff model pick; Codex hooks (`.codex/hooks.json`, `apply_patch` with the patch in `command`) and Oh My Pi's `tool_call` event (`toolName`, `input`, `{ block, reason }`) were read from the installed binaries.
- **Cost**: providers that report cost (Claude Code) count in dollars and toward the daily cap; native sessions are charged dsh token-meter estimates (marked as estimates) that count toward token budgets, not the dollar cap.
- **State lives in Terrarium's own event log** (`<DSH_HOME>/terrarium/<office>.jsonl` + snapshots), not a dsh session log (§3): same guarantees, simpler to own.
- **Escalation's "stronger model" rung** hands the task to another person in the same role (preferring a different model); it does not change anyone's model.
- **Scope at hand-off** is checked on the worktree diff; tasks without a worktree (no git, or asset/research routes) rely on the live hook guard.
- **Phone app**: separate deliverable in `mobile/` (never compiled: no Mac here).

## 1. Goal

Terrarium is a self-contained harness that runs a team of AI agents like an **office**:

- Everyone has a **role** (a job), a desk (an inbox) and a manager.
- Work arrives as **tasks** with requirements, a priority and a deadline or budget.
- People **pass work along**: a coder hands a build to a tester, the tester sends it to review, review sends it back or signs it off.
- Urgent work jumps the queue, blocked work waits, and nobody sits idle while something they can do is waiting.
- The **user** is the boss: they can create tasks by hand, set priorities, assign people and sign things off. Or they can just talk to the **Advisor** and let it run the office.

Agents can be DeepSeek, any API model, local models, Claude Code, Codex or Grok/ACP agents, mixed freely. Teams run for hours or days without losing work.

Terrarium is a **deepseek-harness plugin bundle** (server half + UI half). It has no fork of dsh and no outside files it depends on: no Obsidian vault, no Markdown board, no lock files.

### Non-goals (v1)

- No new agent loop, model adapter framework, session store or sandbox: dsh has them.
- No cloud hosting. Local-first, one machine (Windows primary), optional SSH hosts later.
- No dependency on Planetarium 1.x files. A one-time importer for old `Board.md` boards is optional (§11).

## 2. What we build on

### 2.1 deepseek-harness

Read from the repo (READMEs, docs, design notes; source not audited):

| Need | dsh gives | Gap Terrarium fills |
|---|---|---|
| Plugin model | Cordis kernel, everything is a plugin; bundles + `cordis.patch.yml`; `dsh plugin add` | — |
| UI extension | Client plugins (`dsh.client` + `exports["./client"]`) can add sidebar pages, session tabs, right-sidebar tabs, header buttons, menus (§8). **Verified locally** (§8.3) | — |
| Durable state | Append-only JSONL+zstd session logs, checkpoints, `ctx.sessionProjections` | The office's own records (tasks, staff, hand-offs) |
| Sub-agents | `ctx.subagents`: `spawn`, `fork` (multi-turn), `acp`, `codex`, `claude-code`, `dsh-sdk` (one-shot); 8 active, depth 1 default; abort/interrupt | Multi-turn external agents |
| Team board | `agent-team`: task DAG in one session | Single process, no priorities, routing or wake-up. Terrarium replaces it with its own office model |
| Long horizon | compaction + overflow recovery, spill, `goal`, RFC 5545 `schedule`, background `jobs` | Dispatcher, supervisor, budgets |
| Models | `llm-deepseek`, `llm-pi-ai` (OpenAI, Anthropic, Gemini, any OpenAI-compatible incl. local) | Local engine lifecycle, per-role models |
| Interop | ACP server + client, TS/Python SDK, webhooks, `hooks-claude-code` / `hooks-codex` | Hook bridge, Terrarium MCP for outside agents |
| Safety | sandbox read-only / workspace-write / full; approvals fail closed | Windows sandbox is `partial` |

Hard facts:

- **Pre-stable API.** Breaking changes expected, lockstep versions. → Pin an exact dsh version, keep dsh calls behind one `dshCompat` module, read each `docs/upgrade-guide/`.
- **Attribution required.** Adapters must send `User-Agent: deepseek-harness/{version}`. Official DeepSeek requests also send a user id header and the list of loaded plugins. → State this in the README.
- **Node `^24.22.3 || >=26.13.1`**, pnpm.

### 2.2 Grok Build (copy list)

xAI's page refused fetch (403). The list below comes from third-party write-ups (May–Oct 2026): feature ideas, not verified behaviour.

| Grok Build feature | Terrarium plan |
|---|---|
| Up to 8 parallel subagents, each in its own git worktree | Every code task gets its own worktree + branch (§6.5) |
| Plan mode: plan needs approval before edits | **Sign-off gate** on new plans (§6.3) |
| Arena: several agents try the same task, best wins (unverified) | **Competition tasks** (§6.6) |
| Headless `-p` with JSON output, resume flags | `terrarium run` CLI (§8.4) |
| ACP agent over stdio | Drive Grok via `grok agent stdio`; expose the Advisor over ACP |
| AGENTS.md, skills, plugins | Roles are skills + presets (§4) |
| `/skillify` (turn a session into a skill) | "Make this a role/procedure" from a finished task |
| Hooks `PreToolUse` / `PostToolUse` / `SessionStart` | Hook bridge (§7.3) |
| MCP config import | Import on first run |
| `/memory` + `/dream` consolidation | Office handbook + nightly tidy-up (§6.7) |
| Bash allow-lists, read-only tools | Per-role permission preset |

### 2.3 Kept from Planetarium 1.x (ideas only)

Scopes, `app:` scopes for single-instance apps, dependencies, "done when", budgets, build → test → review → merge, per-task worktrees, heartbeats, `needs user`, STOP orders, roles. They become typed records enforced by the Host instead of Markdown lines that agents had to obey by convention.

## 3. Architecture

```
       user (Terrarium pages in dsh desktop/web, chat, phone via dsh remote)
                              │
                       ┌──────▼──────┐
                       │   Advisor   │  office manager; dsh agent with Terrarium tools
                       └──────┬──────┘
┌─────────────────────────────▼──────────────────────────────────┐
│ Terrarium Host (plugins inside the dsh Host process)            │
│  office store ── tasks, staff, roles, hand-offs, inboxes, notes │
│  dispatcher   ── picks next task per person by priority & fit   │
│  supervisor   ── heartbeats, stalls, budgets, STOP              │
│  model hub    ── API providers + local engine lifecycle         │
│  hook bridge  ── events from outside agents                     │
│  Terrarium API── MCP server + SDK methods + ACP                 │
└───────┬───────────────┬──────────────┬───────────────┬─────────┘
   dsh sessions     Claude Code     Codex        ACP agents (Grok…)
   (any model)      Agent SDK       app-server   + outside sessions via MCP
```

- **Runs inside dsh.** Terrarium's server half is dsh plugins in the Host process: the desktop app's host, or `dsh --profile terrarium` as a headless web host for unattended runs.
- **One writer.** Only the Host writes office state, so there are no locks. Agents and the UI change things only through Host tools/API, which check every rule (§5.4).
- **Durable.** Every change is a typed event in a dedicated dsh session log per office (crash-safe, replayable). The current state is a `sessionProjection` of it. After a crash or restart, the office resumes exactly where it was.
- dsh's `agent-team` is not used. Terrarium's model has priorities, routing and roles that `agent-team` lacks.
- **Every staff member is their own dsh session**, started by the Host, not a sub-agent of the Advisor. This avoids dsh's sub-agent limits (8 active, depth 1), keeps the Advisor's turn from staying open while others work, and gives each person a normal Chat tab. To verify in M0: that a Host plugin can create and drive sessions (dsh `schedule` and `webhook` already do).
- **Code decides, models do the work.** Dispatching, rule checks, stall detection, budgets and progress % are plain code with no model calls. Models are used only for the work itself and for the Advisor's judgement.

### 3.1 Office store

The store is the office's memory, so it is built to stay small and fast however long the office runs, and to show each person only what their job needs. Details: `CONTRACTS.md` §9.

**Two layers per task**

| Layer | Holds | Who reads it |
|---|---|---|
| **Brief** (in office state) | Title, requirements, priority, a one-line "where it stands" summary, short progress lines, last 12 history lines | Every agent in its task brief; the Board |
| **Long** (one document per task, on disk) | Full description, every step, full progress notes, every check with its evidence, each hand-off with the agent's full report | On demand: `terrarium_read_long` (paged, with outline and section filter), the task panel's "Full record" |

An agent gets the brief when it takes a task and reads the long record only when it needs the history ("read it before redoing work"). Hand-offs carry both: a one-line note (brief) and a report (long).

**Access by role**

- Advisor and the user see everything.
- A Lead sees its whole team's work.
- Everyone else sees, in full: their own tasks and work they could pick up. They see a one-line stub of tasks theirs depend on (or that depend on theirs), and nothing else.
- Agents see other staff's name, role and status only, their own inbox items, their own role's description, and only the handbook notes their role may read (notes can be limited to roles).
- Writes are checked per action: only the assignee works a task; only managers change requirements, priorities, assignees, the goal or staff; anyone may propose tasks and add notes.
- The long record needs full access; a stub never unlocks it.

**Efficiency**

- Every change is one appended event; the live state updates in place. A revision number lets the UI skip downloads when nothing changed.
- A snapshot every 500 events moves old finished tasks into a small archive (still counted for dependencies and goal %), rotates the event file, and keeps start-up to snapshot + at most 500 events.
- Heartbeats are written at most once a minute; summaries, notes and history lines are length-capped.

### 3.2 Design rules

**Compatibility**

- Target the installed dsh build; test against that and the newest. All dsh calls go through `dshCompat`. At start-up Terrarium probes each service and UI slot it needs; a missing one turns off that feature with a visible notice instead of crashing.
- Every engine declares what it supports (§7.1), and each missing ability has a set fallback. No feature assumes the best engine.
- The lowest common path is MCP plus a text brief, so any agent that can call MCP tools can be staff.
- Office events carry a schema version and migrate forward on load, following dsh's own session-format rules.
- Windows first: scopes compare case-insensitively with `/` and `\` treated the same; worktrees live under a short root (e.g. `C:\tw\T-42`) with `core.longpaths` on. Long paths already broke a plain checkout of dsh on this machine.

**Efficiency**

- No polling by models. Agents are started by events and exit when their turn is done; an idle office spends nothing.
- The Advisor never reads other agents' transcripts. It gets a short digest of changes, batched over a few seconds, and can open a task's detail on demand.
- One task, one fresh context. Briefs carry only the task, its hand-off note and the handbook lines that match its scope (capped), with the stable part (role description, handbook) first so provider prompt caches hit.
- Model tiers per role: cheap or local models for routine building and testing, strong models for the Advisor, review and send-backs that failed twice.
- Local engines: tasks are batched per loaded model so the GPU doesn't swap models back and forth; a swap happens only when the other queue has waited past a threshold.
- Per-provider limits on parallel requests, with backoff, so eight agents don't trip rate limits.
- Worktrees are removed after merge, and one shared dependency cache is used where the project's tooling allows.

**Long runs**

- The office store is the memory, not anyone's chat. The Advisor and every staff member can be restarted with a fresh context at any time and rebuild from the store.
- Tasks carry **progress notes** (what's done, what's left, what was tried), updated at each step boundary, so a replacement agent continues instead of restarting.
- Every dispatch step is journaled as intent → started → result. On restart the Host reconciles: a task marked in progress with no live agent is resumed from its session, or requeued with its notes.
- Nothing loops forever (§6.2): send-backs, retries and loops all have limits that escalate.
- Main stays working (§6.5): merges go through a queue that runs the project's checks.
- The office keeps moving while you're away: questions for you queue in the Inbox, other work continues, and when everything left is blocked on you the office goes idle instead of burning tokens.

## 4. People and roles

### 4.1 Staff

Each agent is a **staff member**:

| Field | Meaning |
|---|---|
| Name | `Coder 1`, or a custom name |
| Role | One job (below); can be changed by the Advisor or user |
| Engine | `native:<model>` (dsh agent on DeepSeek/API/local), `claude-code`, `codex`, `acp:<agent>`, `outside` (a session that joined via MCP) |
| Capacity | How many tasks at once (default 1); local models also limited by engine slots (§7.2) |
| Status | working · idle · waiting · away (lost heartbeat) · off |
| Inbox | Tasks assigned, hand-offs to accept, messages, review requests |

The user **hires** (adds) and **lets go** (removes) staff on the Team page, or asks the Advisor to. The Advisor suggests hiring when queues pile up and letting go when people idle.

### 4.2 Roles (jobs)

A role is a record the user can edit in the UI:

- **Job description**: the role prompt (what they do, how, what they never do).
- **Can take**: which task types/stages (build, test, review, research, design…).
- **Permissions**: dsh permission preset (Tester/Researcher read-only, Coder workspace-write…).
- **Default engine + model + effort**.
- **Reports to**: Advisor or a Lead.

Shipped roles: **Advisor** (manager), **Lead** (runs one area on big teams), **Coder**, **Builder** (assets, maps, models), **Tester**, **Reviewer**, **Researcher**, **General** (anything but managing). Users add their own (e.g. Animator, Writer).

### 4.3 Advisor (office manager)

The one agent the user talks to. It:

- Turns the user's goals into tasks with requirements and priorities.
- Staffs the office: assigns roles, suggests hires, sets Leads on big teams.
- Watches progress, unblocks, breaks ties, re-prioritises.
- Does final review and merge (unless a Reviewer role exists), and signs off on routine work.
- Brings anything only the user can decide to the user (`needs user`), all together, with who asked and why.
- Posts a short **stand-up** when things change, plus a daily summary: done, in progress, blocked, spend.
- Never builds or tests itself. Can ask a **critic** sub-agent for a second opinion on plans and reviews.
- Works from the office store, not its chat history. Each time it wakes it gets a digest (what changed, what's blocked, spend against budget, the goal). When its context fills, the Host starts a fresh Advisor session from the store; your chat with it carries over as a summary.
- Re-checks the plan against the goal at set points (each milestone, or every N finished tasks), so a long run doesn't drift.

## 5. Tasks and the board

### 5.1 Task fields

| Field | Notes |
|---|---|
| ID, title, description | `T-42` auto |
| **Requirements** | Checklist of "done when" items. The builder aims for them, the tester ticks them with evidence |
| **Priority** | `P0 urgent` · `P1 high` · `P2 normal` (default) · `P3 low` |
| Due / budget | Optional deadline; time/token/$ budget (default 45 min) |
| Role | Which job should do it (or any) |
| Assignee | A specific person, or empty for the dispatcher to choose |
| Route | Stages it passes through (§5.3); default by task type |
| Depends on | Tasks that must finish first |
| Scope | Files/folders/globs it touches, plus `app:<Name>` for single-instance apps |
| Branch / worktree | Set automatically for code tasks |
| Attachments | Files, links, screenshots, research write-ups |
| Progress notes | Done / left / tried, kept current by the assignee (§3.2) |
| Attempts | Count of send-backs and retries, used for escalation (§6.2) |
| Comments / history | Every change, hand-off and result, with who and when |
| Created by | User, Advisor, Lead, or an agent (follow-up work) |

### 5.2 Statuses

`proposed` (waiting for sign-off) → `ready` → `in progress` → in a route stage (`testing`, `review`, …) → `done`. Side states: `blocked` (dependency, approval or question), `needs user`, `failed`, `cancelled`.

### 5.3 Routes (passing work along)

A route is the list of desks a task goes through, like an office workflow:

| Task type | Default route |
|---|---|
| Code | Coder → Tester → Reviewer/Advisor → merge |
| Asset | Builder → Tester → Advisor |
| Research | Researcher → Advisor |
| Docs / config | General → Advisor |
| Custom | Any list of roles the user or Advisor sets |

- **Hand-off**: when a stage finishes, the person hands it on with a note ("run the net tests, check reconnect"). It lands in the next role's queue, or a named person's inbox.
- **Send back**: a failed test or rejected review returns it to the **same person** who built it, with what broke and how to reproduce, at the top of their inbox.
- **Delegate**: anyone can split off a sub-task ("needs a model for this", "needs a research answer") into the right role's queue. Their task waits on it.
- **Ask for help / escalate**: message a person, a role ("any Researcher"), their Lead, or the Advisor. `needs user` goes up to the Advisor, who asks the user.
- **Reassign**: the Advisor or user moves a task to someone else; the history and worktree go with it.
- Nobody tests or reviews their own work.

### 5.4 Rules the Host enforces

- Two in-progress tasks can't share a scope (file overlap or same `app:`). The second waits, or asks the owner for approval.
- Dependencies must be done before a task becomes `ready`. A dependency that would form a cycle is refused when it's added.
- Requirements can be changed only by the user, the Advisor or a Lead, and every change is in the history. Builders can't loosen their own task.
- Only roles allowed to take a stage can take it; only the assignee (or their parent agent) can update it.
- Hand-off results are checked: the diff must stay inside the scope (out-of-scope edits fail the task), and required fields must be present.
- Budgets: warn at 80%, require Advisor approval to go past 100%.

### 5.5 Priority and picking work

The dispatcher fills each free person's capacity with the best task they can take:

1. Orders addressed to them, then send-backs of their own work.
2. Higher priority first. P0 can **pre-empt**: the Advisor may pause someone's P2/P3 task (saved, handed back to the queue) to start a P0.
3. Within a priority: overdue first, then tasks that unblock the most other tasks, then oldest.
4. Waiting hand-offs (tests, reviews) count as one priority level above their task's priority, so finished work doesn't pile up.

Outside agents (MCP) ask for work the same way ("next task for me") and get the same answer.

### 5.6 The user's controls (manual task creation)

On the **Board** page (§8.1) the user can:

- **New task** button: a form with title, description, requirements checklist, priority, role, assignee, due/budget, depends-on picker, scope, route, attachments. Saved tasks go straight to `ready` (the user's own tasks skip sign-off).
- Quick add: a one-line box (`Fix shop button · P1 · Coder · scope src/ui/shop/**`) that fills the same fields.
- Drag cards between columns, drag to reorder priority within a column, change priority from the card's menu.
- Assign or reassign, add or remove requirements, comment, attach files, cancel, reopen.
- Approve proposed plans (sign-off gate), answer `needs user` questions, approve budget overruns.
- **STOP all** / resume, and pause a single person.
- Chat equivalent: "Advisor, add a P1 task for…" does the same through Terrarium tools.

## 6. Running long jobs

### 6.1 Dispatcher

Event-driven, not polling. It wakes on task created, task ready, hand-off, person free, budget change and STOP. Then it starts or continues agents through the adapters (§7.1).

### 6.2 Supervisor

- Heartbeats come from hooks and dsh events, not agents remembering to stamp them.
- Stall: no progress for N minutes, the same tool + arguments repeated K times, or budget passed. The supervisor messages the person, then interrupts and requeues with a hand-off note.
- A person that is away for 10 minutes has their tasks returned to the queue, with history, progress notes and worktree intact.
- **Escalation ladder** for a task that keeps failing: after 2 send-backs it goes to a stronger model or a different person; after 3 the Advisor must split, re-scope or cancel it; after that it becomes `needs user`. Loops drawn on the Team board carry a maximum number of rounds and follow the same ladder.
- **Provider trouble**: each role has a fallback model. Rate limits and outages back off, then switch to the fallback; if nothing is available, the task waits without burning retries.
- **Daily cap**: when the office's daily budget is reached, dispatch pauses (running steps finish and save) and the Inbox gets one approval request.
- Scope waits are checked for deadlock (A waits on B, B on A); the lower-priority task backs off.
- Spend is tracked per task, per person and per office per day: provider-reported usage where available, dsh token meter otherwise (marked as an estimate).

### 6.3 Sign-off gate

Tasks the Advisor or agents create start as `proposed` when the gate is on. The user signs off in the Board page, chat or phone. Setting per office: `on` · `off` · `only over budget / P0`.

### 6.4 Orders and STOP

The Advisor (or user) can give an order to a person, a role or everyone, e.g. "Nobody touches `maps/**` until T-20 lands". **STOP** pauses dispatch and interrupts every agent at its next step. Resume continues from saved state.

### 6.5 Code tasks

Every code task gets a git worktree and a `terrarium/T-x` branch. The tester tests in it. Binary assets (maps, `.blend`) are protected by scope instead.

**Merge queue.** After review, branches merge one at a time:

1. Rebase onto current main. A conflict sends the task back to the builder with the conflicting files.
2. Run the project's check command (set per office, e.g. the test suite). A failure sends it back with the output.
3. Merge, then remove the worktree.

If main breaks anyway, the Host reverts the last merge and reopens its task as P0. Long-lived branches are rebased whenever a merge touches files in their scope, so conflicts show up early instead of at the end.

### 6.6 Competition tasks

A task with `competitors: 3` runs 3 people (ideally different models) in separate worktrees. Testers check each against the requirements; the Advisor or user picks the winner; the losing branches are dropped. It costs more, so it's off by default.

### 6.7 Office handbook (shared memory)

- Sections: commands, conventions, gotchas, decisions. Agents add one-line lessons; each line records who added it and when.
- Briefs include the handbook lines relevant to the task's scope and role.
- A nightly scheduled tidy-up merges duplicates and proposes edits for the Advisor to approve.
- Research write-ups are attachments, and their one-line takeaway goes in the handbook.

## 7. Agents, models and hooks

### 7.1 Agent engines

| Engine | How it runs | Follow-ups |
|---|---|---|
| Native, on DeepSeek, API or local model | Its own dsh session with Terrarium tools | Yes, multi-turn, cold-resumable |
| Claude Code | Agent SDK through a `persistent-external` provider | Yes: resumes the same SDK session |
| Codex | app-server through the same provider | Yes: resumes the same thread |
| ACP agents (Grok Build, Gemini CLI, …) | ACP client | Yes if the agent supports `session/resume`, else a new session with a hand-off summary |
| Outside sessions | A user-opened Claude Code / Codex / Oh My Pi session that connects to the **Terrarium MCP server** and joins as staff | They call `next_task`, `hand_off`, `ask`, `add_note` |

dsh's built-in `claude-code`, `codex` and `acp` providers are one-shot, so Terrarium adds one `persistent-external` provider that stores the external session id per task. Each such staff member still has a thin dsh session as its desk, which holds the Chat and Desk tabs and relays to the external agent.

**Same brief, same result for every engine.**

- Brief: task, requirements, scope, worktree, role description, relevant handbook lines, budget, hand-off note, progress notes.
- Result: `done | passed | failed | blocked | needs_user`, evidence, lessons. It's returned through a `hand_off` tool call or structured output where the engine has one; otherwise as a JSON block in the final message, with one re-ask if it doesn't parse.
- Files changed are read from the worktree diff, not taken from the agent's word.

**What each engine supports, and the fallback when it doesn't:**

| Ability | Native | Claude Code | Codex | ACP | Outside (MCP) | Fallback |
|---|---|---|---|---|---|---|
| Resume same session | yes | yes | yes | some | n/a | New session + progress notes + hand-off summary |
| Live hooks (heartbeat, deny out-of-scope write) | yes | yes | yes | no | if user installs hooks | Process liveness for heartbeat; scope checked on the diff at hand-off |
| Reported cost | yes | yes | yes | some | no | Estimate from token meter, or time only; marked as estimate |
| Terrarium tools | built in | via MCP | via MCP | via MCP if agent supports MCP | via MCP | Text brief in, JSON block out |
| Interrupt / STOP | yes | yes | yes | `session/cancel` | on next tool call | Kill the process; task requeued with notes |

"Some" and the Claude Code/Codex columns are to be confirmed per agent in M3; the table is the contract the adapters must fill in, and the UI shows each staff member's actual abilities.

Testers and reviewers default to a different model from the builder when one is configured, so the same blind spot doesn't pass its own work.

### 7.2 Models

**API providers.** DeepSeek (`llm-deepseek`), Anthropic, OpenAI, Gemini, and any OpenAI-compatible endpoint (OpenRouter, xAI, …) via `llm-pi-ai`. Chosen per role or per task. On the Models page you paste a key once: Terrarium saves it as a Windows user environment variable (name must end in `_KEY` or `_TOKEN`), sets it for the running host, and only ever shows whether it is set. Keys never go into Terrarium's own files or onto a command line.

**Local models.** A local model is a **profile** the Host can start, health-check and stop, then expose as an OpenAI-compatible endpoint.

| Field | Example |
|---|---|
| Name | `qwen-coder-q4` |
| Inference engine | `llama.cpp` · `vLLM` · `Ollama` · `strata` · `custom` |
| Engine binary / command | `C:/…/llama-fn/llama-server.exe` |
| Model file | `D:/models/qwen3-coder-30b-q4_k_m.gguf` (file picker; Ollama: model tag) |
| Port | `8080` (auto if blank) |
| Parallel slots | how many agents may use it at once (default 1) |
| Context size | tokens; briefs and compaction are sized to it |
| Tool calling | yes / no, checked with a one-call self-test when the profile is saved; "no" limits the model to text-in, JSON-out tasks |
| Settings | list, see below |

Engine presets:

| Engine | Launch template | Model flag | Health |
|---|---|---|---|
| llama.cpp | `<bin> --host 127.0.0.1 --port <port>` | `-m <file>` | `GET /health` |
| vLLM | `vllm serve <file> --port <port>` | positional | `GET /v1/models` |
| Ollama | `ollama serve` (shared) | `ollama pull <tag>` | `GET /api/tags` |
| strata | user-set template (defaults to llama.cpp style) | `-m <file>` | `GET /health` |
| custom | user template with `<bin> <file> <port>` slots | — | user URL |

**Settings ("Add setting").** Click **Add setting**, then:

1. **Name**: e.g. `Speculative decoding`.
2. **Flag**: e.g. `--spec-type ngram-mod --draft-max X --draft-min Y`.
3. **Type**:
   - **Toggle**: when on, the flag is added as written; when off, it's left out.
   - **Variable**: the flag contains `X` and/or `Y`. The UI shows one input per placeholder (X, Y), and their values replace them at launch.

```json
{ "name": "Speculative decoding", "flag": "--draft-max X --draft-min Y",
  "type": "variable", "values": { "X": "48", "Y": "4" }, "enabled": true }
```

Rules:

- Only standalone `X` / `Y` tokens are replaced (whole word, case-sensitive). A flag with no `X`/`Y` can't be saved as Variable.
- Settings apply in list order (drag to reorder); each can be turned off without deleting it.
- A preview shows the exact final command before saving.
- Launch is an argument list, never a shell string, so values can't inject commands.
- A changed setting restarts the engine only once no agent holds a slot.
- Settings can be copied between profiles.
- Slots are a hard limit. The Host doesn't start a second heavy engine while one is loaded unless the user has marked the two as allowed together (VRAM).

### 7.3 Hook bridge

- The Host takes events on `127.0.0.1` with a per-office token. Terrarium ships hook configs for Claude Code (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`), Codex and Oh My Pi.
- Uses:
  - Heartbeats.
  - Scope enforcement: a write outside the task's scope is denied at `PreToolUse`.
  - Live activity on the board.
  - Stall detection.
  - Cost capture.
- Native agents produce the same events from dsh `tools/pre-execute` / `post-execute`. Every agent ends up in one activity stream.

### 7.4 Terrarium API (driving Terrarium from outside)

- **MCP server**: staff tools for outside agents (`join`, `next_task`, `hand_off`, `ask`, `add_note`, `leave`) and boss tools for trusted clients (`create_task`, `set_priority`, `assign`).
- **SDK methods** (TS/Python JSON-RPC): `office.status`, `task.create`, `task.update`, `advisor.send`, `stop`.
- **ACP**: talk to the Advisor from any ACP editor.
- **Webhook**: GitHub issues/PRs become tasks (dsh `webhook-github`, experimental).

## 8. Interface (inside the dsh app)

### 8.1 Overview: four views

| View | Where (dsh slot) | Shows |
|---|---|---|
| **Office bar** | Bottom strip, always visible (`shell.bottom`) | People working, P0 count, spend today, **STOP**, and the Advisor's **progress bar** (below) |
| **Board** | Left-sidebar page (`sidebar.panellist` + `main`) | The work: every task by status, with assignee and live status on each card. New task, drag to reorder. The progress bar sits large across the top |
| **Team** | Left-sidebar page | The structure: how the Advisor has organised people. No current work, just names and roles (below) |
| **Inbox** | Left-sidebar page | What waits on you (sign-offs, `needs user`, budget overruns) plus the Advisor's stand-ups |

For detail: the **Desk** tab next to Chat (`conversation.view`) shows one agent's task, requirements and hand-offs. The right-sidebar tab shows the board or a task beside any chat. Ask the Advisor in chat for a plain-words summary. **Models** (§7.2) is a settings page, not an overview.

**Team (workflow board).** A diagram of the office layout:

- Who reports to whom: Advisor → Leads → staff.
- Hand-off routes: Coder → Tester → Reviewer.
- Loops: e.g. Tester ↔ Coder until passing, or a research → build → test cycle repeated per feature.
- Who works in parallel.

Nodes show name and role only. You can drag nodes to move someone under another Lead, change a route by redrawing an arrow, add or remove a loop, or change a role. The Advisor sees your edit as an order and adapts; new hand-offs follow the new layout.

**Progress bar.** The Advisor can put up a large bar for a goal ("Lobby v1: 64%"). It links the bar to a set of tasks. The % is computed from those tasks' ticked requirements, weighted by task size, and updates live as work moves. Clicking it filters the Board to those tasks. The Advisor can retitle it, add tasks it discovers or take it down; you can hide it. One main bar at a time.

### 8.2 Phone

The dsh web client served over the user's own remote access (the existing tailnet/remote-control setup) shows the same pages. No separate server.

### 8.3 Verified

On 2026-11-23, a test client plugin registered a left-sidebar page (`sidebar.panellist` + `main`) and a tab next to Chat (`conversation.view`) in the installed desktop app (0.2.2-rc.3). The user confirmed it worked. The test code was then removed.

### 8.4 CLI

- `terrarium run "<goal>" --json`: headless team run, prints a final report.
- `terrarium status`.
- `terrarium stop` / `terrarium resume`.

## 9. Safety

- Default `workspace-write` inside each task's worktree; Tester/Researcher/Reviewer read-only.
- dsh warns its sandbox is not isolation and Windows enforcement is partial. Recommend a VM/container for unattended runs. Staff run with full access (`danger-full-access`, no approval prompts) by default, so unattended work never waits on approvals; Office settings turns it off, and then each role's own mode applies.
- `needs user` is mandatory for spending money, publishing, credentials and accounts.
- Outside agents' permission modes (dsh defaults: Codex `never`, Claude Code `dontAsk`) are set per role and shown on their staff card.
- The Terrarium API binds to localhost with a token; boss tools need a separate token from staff tools.

## 10. Milestones

| # | Scope | Done when |
|---|---|---|
| M0 spike | ✅ UI tabs verified (§8.3). Remaining: headless run on Windows; `claude-code` / `codex` / `acp` providers; local llama.cpp via `llm-pi-ai`; a Host plugin creating and driving its own sessions; start-up capability probe | One DeepSeek, one Claude Code and one local-model agent each finish a toy task |
| M1 Office core | Office store (events + projection), tasks/roles/staff, Board page with New task, dispatcher with priorities, dispatch journal + restart reconcile, progress notes, native agents, Advisor on digests | User creates 5 tasks by hand with priorities. 3 native agents build → test → review them in priority order. A Host restart resumes |
| M2 Hand-offs | Routes, send-back to same person, delegate, ask/escalate, scope and route rules, worktrees, merge queue with checks, escalation ladder | A failed test returns to its builder, gets fixed, passes and merges with no user help |
| M3 Outside agents | `persistent-external` provider, hook bridge, Terrarium MCP server, engine ability table filled in per agent | A Claude Code agent and a Codex agent work tasks alongside native ones; a user-opened session joins via MCP |
| M4 Models | API providers page, local model profiles + Add setting, slots, tool-calling self-test, per-role models + fallback, model-swap batching | A spec-decoding Variable setting saves, the engine restarts with it, and slots are respected |
| M5 Long runs | Supervisor, budgets + daily cap, provider limits, Advisor session rotation, goal re-checks, sign-off gate, P0 pre-emption, competitions, handbook tidy-up, stand-ups | 8-hour unattended run on a real project: no lost work, main never left broken, a killed Host resumes mid-run, budget report produced |
| M6 Polish | Team workflow board (drag to reorganise), progress bar, Inbox, Desk tab, office bar, phone, CLI, SDK/ACP | User runs the office from the desktop app and phone |

## 11. Risks

- **dsh churn** (alpha, lockstep versions). Mitigation: exact pin, `dshCompat` layer, deliberate upgrades.
- **Windows**: dsh sandbox enforcement is partial; native helper packages ship darwin/linux only. M0 must confirm the rest runs.
- **Telemetry**: official DeepSeek requests include a user id header and the plugin list.
- **Cost**: parallel agents and competitions multiply spend. Budgets ship before competitions.
- **Sessions per staff member** (§3) rests on a Host plugin being able to create and drive sessions. If M0 shows it can't, fall back to sub-agents under a thin per-office parent and raise the dsh limits.
- **Engine abilities** for Claude Code, Codex and ACP agents (§7.1 table) are expected, not yet tested.
- **Grok Build facts are unverified.** Check `grok agent stdio` before M3.
- **Losing the Planetarium 1.x board.** An optional one-time importer (`Board.md` → Terrarium tasks/notes) can cover existing users. Low priority.

## 12. Open questions

1. **Advisor + Reviewer**: should the Advisor do final review by default, or should every office get a Reviewer role?
2. **Pre-emption**: may the Advisor pause running work for a P0 on its own, or only with the user's OK?
3. **"Grok bot harness"**: I took this as xAI **Grok Build**. Correct?
4. **"APIs accepted"**: model APIs (§7.2), an API for others to drive Terrarium (§7.4), or both (proposed: both)?
5. **strata**: launch command and health endpoint for the preset?
6. **Variable placeholders**: only `X`/`Y`, or named ones like `{draft_max}` later?
7. **Default Advisor model**: DeepSeek v4-pro, Claude, or local?
8. **Repo**: new repo `terrarium` (this folder), with Planetarium left as-is?

## Sources

- deepseek-harness @ 4b399c39 (2026-11-22), github.com/deepseek-ai/deepseek-harness: `README.md`, `SAFETY.md`, `docs/architecture.md`, `docs/subsystems/{subagent,agent-team,slots,sidebar-right,client-modules}.md`, `packages/client/*`, `.agents/notes/`
- Installed desktop build 0.2.2-rc.3 (slot names checked in `app.asar` client bundles)
- Planetarium 1.3.1, github.com/androidfail/planetarium (ideas only)
- Grok Build (third-party, unverified against xAI): codersera.com/blog/xai-grok-build-skills-connectors-guide-2026; mer.vin/2026/05/grok-build-cli-…; developersdigest.tech/blog/grok-build-developer-guide-2026; fonearena.com/blog/482869; x.ai/build (403, not read)
