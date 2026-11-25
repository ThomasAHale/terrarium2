# Terrarium

A multi-agent office for [DeepSeek Harness](https://github.com/deepseek-ai) (dsh). You hire a small team (Coder, Tester, Reviewer, Researcher, Builder, an Advisor who manages the office), give them tasks with priorities, and they pass work along a route: build, test, sign-off. Every person is a real agent with their own chat session, and you can step in at any point.

- Tasks with requirements, priorities (P0 to P3), dependencies and scopes (which files a task may touch)
- Roles, hand-offs and send-backs (a failed test returns to the same builder)
- One git worktree per code task, a merge queue that runs your check command
- Budgets (minutes per task, dollars per day), an Inbox for questions, sign-offs and budget requests
- Local models, API models, and Claude Code / Codex as staff
- A CLI, a phone app and an MCP server for your own agents

## Install

Use the harness CLI:

```
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add <path to this folder>
```

Restart DeepSeek Harness. Terrarium appears in the left sidebar. Needs Node 24 (`^24.22.3 || >=26.13.1`), the version dsh itself requires.

## First steps

1. **Team -> Project folder.** Pick the folder the team works in. If it is a git repository, code tasks get their own worktree. Optionally set a check command (the checkmark button, for example `npm test`) that must pass before work merges.
2. **Hire.** On the Team page add a person, pick a role and a model. Hire an Advisor first: new staff report to them.
3. **New task.** On the Board, press New task. Give it a title, requirements ("done when" lines), a priority and, for code, a scope. Your tasks start as ready; staff pick work by priority.
4. **Advisor.** Board -> Advisor opens a chat with the office manager. Ask it to plan, split work or explain what is going on.
5. Watch the Board columns (ready, in progress, testing, review, blocked, done). Questions land in the **Inbox**; answer there (or with `terrarium answer`).

## Models

Open the **Models** page and add entries of three kinds:

| Kind | What it is |
|---|---|
| Local | llama.cpp, vLLM, Ollama, strata or a custom server Terrarium starts, health-checks and stops. It is self-tested for tool calling when it starts; models without tool calling work text-in, JSON-out. Engines start on their own when staff on them have work (Office settings can turn that off) |
| API | OpenAI, Anthropic, Gemini or any OpenAI-compatible endpoint |
| Agent | Claude Code, Codex, or any ACP agent (e.g. `grok agent stdio`) |

API keys are never written to Terrarium files. Enter a key in the UI and it is saved as a **Windows user environment variable** (the entry stores only the variable name, for example `OPENAI_API_KEY`). Staff pick a model from a dropdown; agent entries show up as "Agents (CLI)". Claude Code and Codex staff run one headless turn per task in the task's worktree.

## Command line

```
node bin/terrarium.mjs <command>      # or `terrarium` when the package is linked/installed
```

| Command | Does |
|---|---|
| `status [--json]` | office, goal %, tasks per column, staff and what they work on, open inbox items |
| `run "<goal>" [--role R] [--priority N] [--wait] [--json]` | with an Advisor: a headless team run (the Advisor plans the goal, the run follows the goal bar and prints a final report). Without one, or with `--role`: one task (and the goal bar if none); `--wait` follows it. Exit 0 done, 2 waiting on you, 1 error |
| `task add "<title>" [--req "..."]... [--priority N] [--role R] [--scope a,b]` | add a task |
| `inbox` / `answer <I-n> "<answer>"` | list and answer questions |
| `stop` / `resume` | stop or resume the whole office |
| `import <Board.md> [--dry-run]` | import a Planetarium 1.x board (Tasks, Queue, Completed; Requests, Orders and Messages are skipped) |

The host listens on `http://127.0.0.1:47900`. Override with `--url` or `TERRARIUM_URL`; for remote use pass `--token` or `TERRARIUM_TOKEN` (the remote token, see below). If the host is not running you get `Terrarium host not running at <url>`.

## Phone

Team -> **Phone** shows pairing details. Set the bind address there (your PC's Tailscale IP, or `0.0.0.0`; it takes effect on the next start) and use the shown token. Requests with `Authorization: Bearer <token>` can use the whole API from other devices; without a token the API stays loopback-only. Only expose it over a network you trust (a tailnet), never the open internet. The iOS app lives in `mobile/`.

## Connect your own Claude Code

Team -> **Connect agent** shows a ready command, like:

```
claude mcp add --transport http terrarium http://127.0.0.1:47900/mcp/<token>
```

Then in that Claude Code session call `terrarium_join`; it becomes a staff member and can take tasks, hand off, ask and add notes. The token is private to you: treat it like a password. Browsers are refused on `/mcp`.

That token carries the staff tools only. Tools that create tasks or manage people (`terrarium_create_task`, `terrarium_update_task`, `terrarium_hire`, …) need the separate boss token: `GET /api/mcp` returns both URLs, and the token files are `mcp-token` and `mcp-boss-token` in the office folder.

For heartbeats, live activity and the scope guard in a session you started yourself, install a hook config from `hooks/` (Claude Code, Codex, Oh My Pi); see `hooks/README.md`.

## Claude Code and Codex as models

Terrarium registers two extra providers with DeepSeek Harness, **Claude Code** and **Codex**, so their models (your Claude and ChatGPT plans) appear in DeepSeek Harness's normal model picker and can run chats, the Advisor or any staff member. Each request runs the CLI once with its own tools turned off; DeepSeek Harness's tools (including Terrarium's) are called through a text protocol. The endpoint is served by the Terrarium host on loopback with a per-run key. Requests count against your Claude Code / Codex plan limits, and each turn starts a CLI process, so expect a few seconds per reply.

## Image to 3D (TRELLIS.2)

Staff have a `terrarium_image_to_3d` tool: one image (a file in the task folder, or a URL) becomes a textured `.glb` saved in the task folder (default `assets/3d/<name>.glb`). It runs Microsoft's [TRELLIS.2](https://github.com/microsoft/TRELLIS.2) on its public Hugging Face Space, so the image is sent to Hugging Face and nothing is installed locally. Anonymous use gets only a few minutes of GPU a day; for real use, create a free access token at huggingface.co/settings/tokens and save it as `HF_TOKEN` (Models page → any API entry's key field takes the variable name, or set it as a Windows user environment variable), then restart DeepSeek Harness.

## Drive it from code or an editor

- **JavaScript**: `import { connect } from 'terrarium/sdk'`, then `office.status()`, `task.create()`, `task.update()`, `advisor.send()`, `stop()`.
- **Python**: `python/terrarium.py` (standard library only): `connect().task_create({...})`, `advisor_send("...")`.
- **ACP editors**: set the agent command to `node <Terrarium>/bin/terrarium-acp.mjs`; what you type goes to the Advisor and its replies stream back.
- **GitHub**: point a repository webhook at `/webhook/github` with the secret in the office's `webhook-secret` file. Opened issues become tasks; opened pull requests become review tasks.
- **MCP servers you already use**: on first start Terrarium offers (in the Inbox) to add your Claude Code and Codex MCP servers to DeepSeek Harness, so native staff get the same tools.

## Safety

- Staff work in `workspace-write` inside the task's worktree. Tester, Researcher and Reviewer are read-only.
- dsh warns its sandbox is **not isolation**, and on Windows enforcement is only partial. For unattended runs use a VM or container. `danger-full-access` is an explicit per-office opt-in only.
- Anything that spends money, publishes, or touches credentials and accounts must go to `needs user` (the Inbox). Agents cannot approve their own sign-offs.
- Claude Code and Codex staff have their own permission modes (dsh defaults: Codex `never`, Claude Code `dontAsk`), set per role and shown on the staff card. Their file writes are checked against the task's scope.
- The API binds to localhost, rejects foreign `Host` headers and requires `x-terrarium: 1` on writes. Boss tools need the boss token; the staff token acts only as people who joined through it and never as a manager; run tokens are revoked when their run ends.
- Budgets: per task in minutes, dollars or tokens (80% warning, 100% asks you and the Advisor), and a daily dollar cap that stops new work when reached.
- dsh is pre-1.0 and breaks between versions. Terrarium pins the dsh packages it was tested with (`package.json` peer dependencies) and keeps every dsh call in `lib/dsh-compat.js`; read dsh's upgrade guide before updating.

## Attribution and telemetry

Terrarium is built on DeepSeek Harness, which requires attribution. Adapters send `User-Agent: deepseek-harness/{version}` on model requests. Requests to **official DeepSeek** endpoints additionally send a user id header and the list of loaded plugins (which includes Terrarium). That is dsh's behaviour, not something Terrarium adds; use a non-DeepSeek provider if you do not want it.

## Development

```
node --test          # all tests, plain node:test, no dependencies
```

Design: `SPEC.md`. Module contracts and the HTTP API: `CONTRACTS.md`. License: MIT.
