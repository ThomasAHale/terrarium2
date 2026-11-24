# Hook configs for your own agent sessions (SPEC §7.3)

Terrarium wires hooks automatically for the Claude Code and Codex staff it runs. For a session you start
yourself and join to the office over MCP (`terrarium_join`), install a hook config so your session gets
heartbeats, live activity on the Board and the scope guard on writes.

Your hook URL is the office MCP URL with `/mcp/` replaced by `/hook/`, plus `?staff=<your staff id>`
(the id `terrarium_join` returned). Put it in the `TERRARIUM_HOOK_URL` environment variable; never on a
command line.

| Agent | File | Where it goes |
|---|---|---|
| Claude Code | `claude-code.settings.json` | merge into `.claude/settings.json` (fix the path to `lib/hook.mjs`) |
| Codex | `codex.hooks.json` | `.codex/hooks.json` in the project |
| Oh My Pi | `oh-my-pi/terrarium.ts` | `~/.omp/agent/extensions/terrarium/` |
