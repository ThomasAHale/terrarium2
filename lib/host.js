// Terrarium host: the cordis plugin. Owns the office store, the loopback API, the terrarium_*
// tools the agents call, the supervisor, and any local engines it starts. Code decides; models do the work.
import { homedir } from "node:os";
import { dirname, isAbsolute as isAbsolutePath, join, relative as relativePath, resolve as resolvePath } from "node:path";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { spawn as nodeSpawn } from "node:child_process";
import z from "@deepseek-ai/schemastery";
import { openStore } from "./store.js";
import { createApi } from "./api.js";
import { budgetUsed, dailyCapReached, pickNext } from "./dispatcher.js";
import { canTake, escalation, isWriteTool, scopeViolation, scopesOverlap, writtenFiles } from "./rules.js";
import { brief } from "./brief.js";
import { openDocs } from "./docs.js";
import { can, messageFor, view } from "./access.js";
import { column } from "./dispatcher.js";
import { ENGINES, KEY_ENV, buildCommand, checkHealth, loadProfiles, saveProfiles, startEngine } from "./models.js";
import { PROVIDER_PREFIX, createRunner, providerIdOf, providerOps } from "./runner.js";
import { branchOf, changedFiles, checkMain, createMergeQueue, filesIn, mergeTask, rebaseWorktree, removeWorktree, repoRoot, revertRange, startWorktree } from "./git.js";
import { createMcp } from "./mcp.js";
import { findServers, importOps } from "./mcp-import.js";
import { imageTo3d } from "./trellis.js";
import { CLAUDE_MODELS, listCodexModels } from "./agents.js";
import { CLI_PROVIDERS } from "./cli-endpoint.js";
import { applyPermission, loadDefineTool, mutateMcp, registerBridge, mutateProviders, onPreExecute, probe, registerTool as dshRegister, service, sessionApi, withSessions } from "./dsh-compat.js";
import { randomBytes } from "node:crypto";
import { existsSync as fileExists } from "node:fs";

export const name = "terrarium";
export const inject = ["tools"]; // cordis only hands ctx.tools to plugins that declare it
export const Config = z.object({
	office: z.string().default("default").volatile(),
	port: z.number().step(1).min(1).default(47900).volatile(),
	dataDir: z.string().default("").volatile(), // empty = <DSH_HOME>/terrarium
	webOrigins: z.string().default("").volatile(), // extra UI origins (comma list), e.g. the web profile's http://127.0.0.1:<port>
});

// Sets an API key for this process and saves it as a Windows user environment variable.
// The value goes over stdin and the name through the child's env: neither is ever on a command line.
export function setUserEnv(name, value, { spawn = nodeSpawn, platform = process.platform, env = process.env } = {}) {
	if (!KEY_ENV.test(name)) return Promise.reject(new Error("the variable name must end in _KEY or _TOKEN"));
	env[name] = value;
	// shortcut: only Windows persists the variable; elsewhere it lasts for this run, add it to your shell profile
	if (platform !== "win32") return Promise.resolve("process");
	return new Promise((resolve, reject) => {
		const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
			"[Environment]::SetEnvironmentVariable($env:TERRARIUM_ENV_NAME, [Console]::In.ReadToEnd(), 'User')"],
			{ env: { ...env, TERRARIUM_ENV_NAME: name }, stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
		let err = "";
		ps.stderr.on("data", (c) => { err += c; });
		ps.on("error", reject);
		ps.on("close", (code) => (code === 0 ? resolve("user") : reject(new Error(`could not save ${name}: ${err.trim() || `exit ${code}`}`))));
		ps.stdin.end(value);
	});
}

// A free loopback port, for local model profiles saved with a blank port ("auto").
const freePort = () => new Promise((resolve, reject) => {
	const srv = createServer().once("error", reject);
	srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const val = (v) => (typeof v?.get === "function" ? v.get() : v);

export const SUPERVISE_MS = 60_000;
export const STALE_MS = 10 * 60_000; // a working agent silent this long is marked away
export const RESULTS = ["done", "passed", "failed", "blocked", "needs_user"];
export const SECTIONS = ["commands", "conventions", "gotchas", "decisions"];

export const ROLES = [
	{ name: "Advisor", description: "Office manager. Staffs the office, orders work, reviews and signs off. Does not write code.", canTake: ["review"], permission: "read-only", reportsTo: null },
	{ name: "Lead", description: "Runs one area on a big team. Breaks work down, reviews it, reports to the Advisor.", canTake: ["review"], permission: "read-only", reportsTo: "Advisor" },
	{ name: "Coder", description: "Builds code in the task worktree, inside the task scope. Never tests or reviews its own work.", canTake: ["build"], permission: "workspace-write", reportsTo: "Advisor" },
	{ name: "Builder", description: "Makes assets, maps and models, inside the task scope.", canTake: ["build", "design"], permission: "workspace-write", reportsTo: "Advisor" },
	{ name: "Tester", description: "Checks each requirement against the work and records evidence. Read-only: reports failures, does not fix them.", canTake: ["test"], permission: "read-only", reportsTo: "Advisor" },
	{ name: "Reviewer", description: "Reviews a finished task against its requirements and the code. Read-only.", canTake: ["review"], permission: "read-only", reportsTo: "Advisor" },
	{ name: "Researcher", description: "Finds facts and writes them up with sources. Read-only.", canTake: ["research"], permission: "read-only", reportsTo: "Advisor" },
	{ name: "General", description: "Anything except managing: docs, config, small chores.", canTake: ["docs", "config"], permission: "workspace-write", reportsTo: "Advisor" },
];

export const FLOWS = [
	{ from: "Coder", to: "Tester", kind: "handoff", max: 3 },
	{ from: "Tester", to: "Coder", kind: "loop", max: 3 },
	{ from: "Tester", to: "Reviewer", kind: "handoff", max: 3 },
	{ from: "Builder", to: "Tester", kind: "handoff", max: 3 },
	{ from: "Researcher", to: "Advisor", kind: "handoff", max: 3 },
	{ from: "Reviewer", to: "Advisor", kind: "handoff", max: 3 },
	{ from: "General", to: "Advisor", kind: "handoff", max: 3 },
];

// Events that install the shipped roles and flows. Only on an office with no roles yet.
export function seedEvents(state) {
	if (Object.keys(state.roles).length) return [];
	return [...ROLES.map((r) => ["role.saved", { model: "", ...r }]), ["flows.saved", { flows: FLOWS }]];
}

// Supervisor rules as data: returns [type, data] pairs for the host to append.
// `asked` remembers which escalations were already sent, keyed by task and attempt count.
// inbox.added items come back without an id; the host assigns one at append time.
// Escalations are de-duplicated against the inbox itself (an open system question for that task and
// attempt count), so a restart does not ask again.
export function superviseActions(state, now, { live = new Set() } = {}) {
	const out = [];
	const open = (match) => Object.values(state.inbox).some((i) => i.from === "system" && i.answer === null && match(i));
	// Budgets (SPEC §5.4): 100% asks the user (+30 min / split / stop) and tells the agent to wrap up.
	for (const t of Object.values(state.tasks)) {
		if (t.status === "in_progress" && t.budgetMin && budgetUsed(t, now) >= 0.8 && budgetUsed(t, now) < 1) out.push(["warn", { taskId: t.id, staffId: t.assignee, budgetMin: t.budgetMin }]);
		if (t.status !== "in_progress" || !t.budgetMin || budgetUsed(t, now) < 1) continue;
		if (open((i) => i.kind === "budget" && i.taskId === t.id && i.budgetMin === t.budgetMin)) continue;
		out.push(["inbox.added", {
			kind: "budget", taskId: t.id, from: "system", budgetMin: t.budgetMin, answer: null, createdAt: now,
			text: `${t.id} "${t.title}" has used its ${t.budgetMin} min budget${t.spentUsd ? ` ($${t.spentUsd.toFixed(2)} so far)` : ""}.`,
			options: ["+30 min", "Split", "Stop"],
		}]);
		out.push(["wrap_up", { taskId: t.id, staffId: t.assignee }]);
		out.push(["message.added", { to: "Advisor", taskId: t.id, text: `${t.id} "${t.title}" is over its budget. Approve more with terrarium_update_task (budgetMin), or have it wrapped up.` }]);
	}
	// Daily cap: nothing new starts until the user raises it or the day turns.
	if (dailyCapReached(state, now) && !open((i) => i.kind === "budget" && !i.taskId && i.day === state.spend.day)) {
		out.push(["inbox.added", {
			kind: "budget", taskId: null, from: "system", day: state.spend.day, answer: null, createdAt: now,
			text: `Today's spend reached the $${state.office.dailyBudgetUsd} daily cap ($${state.spend.usd.toFixed(2)}). Nothing new starts until you raise it or tomorrow.`,
			options: ["Raise by $5", "Wait"],
		}]);
	}
	for (const s of Object.values(state.staff)) {
		if (s.status !== "working" || live.has(s.id) || now - s.lastSeen < STALE_MS) continue;
		out.push(["staff.updated", { id: s.id, status: "away" }]);
		for (const t of Object.values(state.tasks)) {
			if (t.assignee === s.id && t.status === "in_progress") out.push(["task.updated", { id: t.id, patch: { status: "ready", assignee: null } }]);
		}
	}
	for (const t of Object.values(state.tasks)) {
		if (escalation(t.attempts) === "stronger" && t.escalated !== t.attempts && t.status === "ready") {
			// SPEC §6.2: after 2 send-backs, a different person (ideally on a different model) takes it over
			const builder = state.staff[t.builtBy];
			const others = Object.values(state.staff).filter((x) => x.id !== t.builtBy && x.role === builder?.role && !x.paused);
			const other = others.find((x) => x.model && x.model !== builder?.model) ?? others[0];
			if (other) out.push(["task.updated", { id: t.id, patch: { assignee: other.id, escalated: t.attempts } }]);
			else out.push(["task.updated", { id: t.id, patch: { escalated: t.attempts } }]);
			continue;
		}
		if (escalation(t.attempts) === "advisor" && t.escalated !== t.attempts && t.status === "ready") {
			out.push(["task.updated", { id: t.id, patch: { status: "blocked", escalated: t.attempts, summary: `Failed ${t.attempts} times: waiting for the Advisor to split, re-scope or cancel it.` } }]);
			out.push(["message.added", { to: "Advisor", taskId: t.id, text: `${t.id} "${t.title}" has been sent back ${t.attempts} times. Split it, re-scope it (terrarium_update_task, then status ready) or cancel it. Next failure goes to the user.` }]);
			continue;
		}
		if (escalation(t.attempts) !== "user" || ["done", "cancelled", "needs_user"].includes(t.status)) continue;
		if (Object.values(state.inbox).some((i) => i.from === "system" && i.taskId === t.id && i.attempts === t.attempts)) continue;
		out.push(["task.updated", { id: t.id, patch: { status: "needs_user" } }]);
		out.push(["inbox.added", {
			kind: "question", taskId: t.id, from: "system", attempts: t.attempts, text: `${t.id} has failed ${t.attempts} times. Retry, reassign or cancel?`,
			options: ["retry", "reassign", "cancel"], answer: null, createdAt: now,
		}]);
	}
	return out;
}

// Model-written lists arrive as a JSON array or a comma list. A JSON string must parse, else the tool call errors.
export function parseList(v, sep = ",") {
	if (v === undefined || v === null || v === "") return [];
	if (Array.isArray(v)) return v.map(String);
	const t = String(v).trim();
	if (t.startsWith("[")) return JSON.parse(t).map(String);
	// split only at top level: "Keep it (real names, Kies), Rename" is two items, not three
	const out = [];
	let cur = "", depth = 0, quote = "";
	for (const ch of t) {
		if (quote) { if (ch === quote) quote = ""; cur += ch; continue; }
		if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
		if ("([{".includes(ch)) depth++;
		if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
		if (ch === sep && depth === 0) { out.push(cur); cur = ""; continue; }
		cur += ch;
	}
	out.push(cur);
	return out.map((s) => s.trim()).filter(Boolean);
}
export const parseRequirements = (v) => parseList(v, "\n").map((text) => ({ text, done: false, evidence: "" }));
export const parseBool = (v) => v === true || String(v).trim().toLowerCase() === "true";

// Cordis runs apply as an effect: it must resolve to a disposer or nothing, never an object
// ("TypeError: Invalid effect"). startOffice returns the store for tests.
// One terrarium (office) runs at a time; switching restarts the host part on the chosen one. Each office
// is its own <name>.jsonl in the data folder; the active one is remembered in active-office.
export async function apply(ctx, config = {}) {
	const dir = val(config.dataDir) || join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "terrarium");
	mkdirSync(dir, { recursive: true });
	const activeFile = join(dir, "active-office");
	let active = (fileExists(activeFile) && readFileSync(activeFile, "utf8").trim()) || val(config.office) || "default";
	let fiber = null;
	let switching = Promise.resolve();
	const offices = {
		list: () => ({ active, offices: [...new Set([active, ...readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6))])].sort() }),
		switch: (name) => {
			// after the reply is sent: stop this office (its API, runner, tools), then start the other one
			switching = switching.then(() => new Promise((r) => setTimeout(r, 100))).then(async () => {
				await fiber?.dispose?.();
				await start(name);
			}).catch((e) => console.warn(`terrarium: switching to ${name}: ${e.message}`));
		},
	};
	const start = (name) => {
		active = name;
		writeFileSync(activeFile, name);
		const run = (c) => startOffice(c, { ...config, office: name, offices }).then(() => undefined);
		// a child plugin, so switching disposes everything this office started; plain contexts (tests) run it directly
		if (typeof ctx.plugin === "function") fiber = ctx.plugin({ name: "terrarium-office", inject: ["tools"], apply: run });
		else return run(ctx);
	};
	await start(active);
}

export async function startOffice(ctx, config = {}) {
	const office = val(config.office) || "default";
	// port 0 (tests, a second office) means any free port, never the default office port
	const port = val(config.port) === 0 ? await freePort() : val(config.port) || 47900;
	const dir = val(config.dataDir) || join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "terrarium");
	mkdirSync(dir, { recursive: true });
	const store = openStore(join(dir, `${office}.jsonl`));
	// Long layer: every task event also lands in docs/<office>/<task>.md (full reports, evidence, history).
	const docs = openDocs(join(dir, "docs", office));
	ctx.effect(() => store.subscribe((state, ev) => {
		try { docs.record(state, ev); } catch (e) { console.warn(`terrarium docs: ${e.message}`); }
	}));
	const profilesFile = join(dir, "models.json");
	const inbox = (data, by) => store.append("inbox.added", { ...data, id: store.nextId("I") }, by);

	for (const [type, data] of seedEvents(store.state)) store.append(type, data, "system");
	// Each terrarium gets its own workspace folder in DeepSeek Harness's default workspace (Documents):
	// <default workspace>/Terrarium/<office>, registered as a dsh workspace so staff sessions group under it.
	ctx.inject(["workspaceRegistry"], (wctx) => {
		(async () => {
			const registry = wctx.workspaceRegistry;
			let folder = store.state.office.projectDir;
			if (!folder) {
				let base = join(homedir(), "Documents");
				try { const id = registry.requireState?.().defaultWorkspaceId; if (id && registry.get(id)) base = registry.get(id).path; } catch { /* no default yet: Documents */ }
				folder = join(base, "Terrarium", office);
				mkdirSync(folder, { recursive: true });
				store.append("office.set", { projectDir: folder }, "system");
			}
			if (fileExists(folder) && !(await registry.resolveByPath(folder).catch(() => undefined))) await registry.create(folder, `Terrarium · ${office}`);
			// staff chats are listed inside the workspace: dsh only lists sessions attached to it, whatever their folder
			const attach = async (sessionId) => {
				const dirNow = store.state.office.projectDir;
				const ws = sessionId && dirNow ? await registry.resolveByPath(dirNow).catch(() => undefined) : undefined;
				if (ws && !ws.sessionIds.includes(sessionId)) await ws.attachSession(sessionId).catch(() => { /* another folder or a deleted session */ });
			};
			for (const s of Object.values(store.state.staff)) { await attach(s.sessionId); await attach(s.deskSessionId); }
			wctx.effect(() => store.subscribe((_state, ev) => {
				if (ev.type === "staff.updated") { attach(ev.data?.sessionId); attach(ev.data?.deskSessionId); }
			}));
		})().catch((e) => console.warn(`terrarium: workspace folder: ${e.message}`));
	});
	// MCP config import (SPEC §2.2): once per office, offer the servers Claude Code and Codex already have
	const importedFile = join(dir, "mcp-imported");
	let mcpFound = {};
	if (!fileExists(importedFile)) {
		writeFileSync(importedFile, new Date().toISOString());
		mcpFound = findServers({ projectDir: store.state.office.projectDir || "" });
		const names = Object.keys(mcpFound).filter((n) => n !== "terrarium");
		if (names.length) inbox({ kind: "mcp_import", taskId: null, from: "system", answer: null, createdAt: Date.now(), options: ["Import", "Skip"],
			text: `Import ${names.length} MCP server${names.length > 1 ? "s" : ""} you use in other agents into DeepSeek Harness, so native staff get the same tools? ${names.map((n) => `${n} (${mcpFound[n].from})`).join(", ")}. Secret env values are not copied; they become credential references.` }, "system");
	}

	const engines = new Map(); // profile name -> { pid, port, stop() }
	const stopEngine = (id) => { engines.get(id)?.stop(); engines.delete(id); };

	// Models-page entries that can run as a model are registered as dsh llm-pi-ai providers ("tr-<name>"),
	// through the same settings service dsh's own Settings → Models page writes. Ids we registered are
	// remembered so deleted entries are removed again; the user's own providers are never touched.
	let settingsService = null;
	const registeredFile = join(dir, "providers.json");
	const syncProviders = async () => {
		if (!settingsService) return;
		let registered = [];
		try { registered = JSON.parse(readFileSync(registeredFile, "utf8")); } catch { /* first run */ }
		const ports = Object.fromEntries([...engines].map(([name, e]) => [name, e.port]));
		const { ops: profileOps, ids: profileIds } = providerOps(loadProfiles(profilesFile), registered, ports);
		// Claude Code and Codex as two more providers, served by this host's /cli endpoint
		const cliIds = Object.keys(CLI_PROVIDERS).map((k) => `${PROVIDER_PREFIX}cli-${k}`);
		const cliOps = await Promise.all(Object.entries(CLI_PROVIDERS).map(async ([kind, label]) => ({
			op: "set", path: ["providers", `${PROVIDER_PREFIX}cli-${kind}`], value: {
				displayName: label, api: "openai-completions", baseURL: `http://127.0.0.1:${port}/cli/${kind}/v1`, apiKeyEnv: "TERRARIUM_CLI_KEY",
				models: [{ id: "default", name: `${label} (default)` }, ...(await cliModels(kind))].map((m) => ({ id: m.id, name: m.name, contextWindow: 200000 })),
			},
		})));
		const ops = [...profileOps.filter((o) => !(o.op === "unset" && cliIds.includes(o.path[1]))), ...cliOps];
		const ids = [...profileIds, ...cliIds];
		if (!ops.length) return;
		try {
			await mutateProviders(settingsService, ops);
			writeFileSync(registeredFile, JSON.stringify(ids));
		} catch (e) { console.warn(`terrarium: could not register models with dsh: ${e.message}`); }
	};

	// One heavy engine at a time (SPEC §7.2): a second local engine starts only when both profiles
	// say they may run together (VRAM).
	const engineSig = (p) => JSON.stringify(buildCommand({ ...p, port: p.port || 0 }));
	const onModelAction = async (id, action) => {
		if (action === "stop") { stopEngine(id); pendingRestart.delete(id); return syncProviders(); }
		const profiles = loadProfiles(profilesFile);
		const profile = profiles.find((p) => p.name === id);
		const others = [...engines.keys()].filter((name) => name !== id);
		const clash = others.find((name) => !(profile.allowTogether && profiles.find((p) => p.name === name)?.allowTogether));
		if (clash) throw new Error(`${clash} is running; stop it first, or mark both profiles "can run alongside other local engines"`);
		const ready = { ...profile, port: profile.port || ENGINES[profile.engine]?.defaultPort || await freePort() };
		stopEngine(id); // restart and start both replace a running engine
		engines.set(id, { ...startEngine(ready), port: ready.port, sig: engineSig(profile) });
		pendingRestart.delete(id);
		await syncProviders();
		selfTestWhenReady(id);
	};

	// A changed setting restarts a running engine only once nobody is working on it (SPEC §7.2).
	const pendingRestart = new Set();
	const noteChangedEngines = () => {
		for (const p of loadProfiles(profilesFile)) {
			const e = engines.get(p.name);
			if (e && e.sig !== engineSig(p)) pendingRestart.add(p.name);
		}
	};
	const restartWhenFree = () => {
		for (const name of [...pendingRestart]) {
			const provider = PROVIDER_PREFIX_LOCAL(name);
			const inUse = Object.values(store.state.staff).some((s) => String(s.model ?? "").startsWith(provider + "/")
				&& Object.values(store.state.tasks).some((t) => t.assignee === s.id && t.status === "in_progress"));
			if (!inUse) onModelAction(name, "restart").catch((e) => console.warn(`terrarium: restart ${name}: ${e.message}`));
		}
	};
	const PROVIDER_PREFIX_LOCAL = (name) => providerIdOf({ name });

	// Local engines follow the work (SPEC §3.2): an engine starts when staff on it have work waiting, and
	// tasks are batched per loaded model. Another heavy engine is swapped in only when the loaded one is
	// idle with nothing queued, or the other queue has waited past SWAP_WAIT_MS.
	const SWAP_WAIT_MS = 10 * 60_000;
	const waitingSince = new Map(); // profile name -> when work for it started waiting with its engine down
	const autoEngines = (now = Date.now()) => {
		if (store.state.office.stopped || store.state.office.autoEngines === false) return;
		const profiles = loadProfiles(profilesFile).filter((p) => (p.kind ?? "local") === "local");
		const onIt = (p) => Object.values(store.state.staff).filter((s) => !s.paused && String(s.model ?? "").startsWith(PROVIDER_PREFIX_LOCAL(p.name) + "/"));
		const queued = (p) => onIt(p).some((s) => pickNext(store.state, s.id));
		const working = (p) => onIt(p).some((s) => Object.values(store.state.tasks).some((t) => t.assignee === s.id && t.status === "in_progress"));
		for (const p of profiles) {
			if (engines.has(p.name) || !queued(p)) { waitingSince.delete(p.name); continue; }
			if (!waitingSince.has(p.name)) waitingSince.set(p.name, now);
			const loaded = [...engines.keys()].filter((n) => !(p.allowTogether && profiles.find((x) => x.name === n)?.allowTogether));
			const free = loaded.filter((n) => { const x = profiles.find((y) => y.name === n); return !x || (!working(x) && !queued(x)); });
			const waitedLong = now - waitingSince.get(p.name) >= SWAP_WAIT_MS && loaded.every((n) => { const x = profiles.find((y) => y.name === n); return !x || !working(x); });
			if (loaded.length && free.length < loaded.length && !waitedLong) continue; // the loaded model still has its batch
			for (const n of loaded) stopEngine(n);
			waitingSince.delete(p.name);
			onModelAction(p.name, "start").catch((e) => console.warn(`terrarium: start ${p.name}: ${e.message}`));
			return; // one start per pass
		}
	};

	const onModelStatus = async () => {
		const out = {};
		for (const p of loadProfiles(profilesFile).filter((x) => (x.kind ?? "local") === "local")) {
			const e = engines.get(p.name);
			out[p.name] = { running: Boolean(e), port: e?.port ?? null, healthy: e ? await checkHealth({ ...p, port: e.port }) : false, restartPending: pendingRestart.has(p.name) };
		}
		return out;
	};

	// Tool-calling self-test (SPEC §7.2): one chat request with a tool against the running engine.
	const servedId = (name) => { const p = loadProfiles(profilesFile).find((x) => x.name === name); return p?.engine === "ollama" && p.file ? p.file : name; };
	// text-in, JSON-out turns for local models without tool calling (SPEC §7.2)
	const runText = async (name, messages, { signal, timeoutMs = 30 * 60_000 } = {}) => {
		const e = engines.get(name);
		if (!e) throw new Error(`${name} is not running`);
		const res = await fetch(`http://127.0.0.1:${e.port}/v1/chat/completions`, {
			method: "POST", headers: { "content-type": "application/json" },
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
			body: JSON.stringify({ model: servedId(name), messages }),
		});
		const j = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(`${name}: HTTP ${res.status} ${j?.error?.message ?? ""}`.trim());
		return { text: String(j?.choices?.[0]?.message?.content ?? "") };
	};
	// A profile is self-tested once its engine answers health checks: on start and after each save (SPEC §7.2)
	const selfTestWhenReady = async (name, waitMs = 120_000) => {
		const until = Date.now() + waitMs;
		while (Date.now() < until && engines.has(name)) {
			const p = loadProfiles(profilesFile).find((x) => x.name === name);
			if (p && await checkHealth({ ...p, port: engines.get(name)?.port })) return onSelfTest(name).catch((err) => console.warn(`terrarium self-test ${name}: ${err.message}`));
			await new Promise((r) => setTimeout(r, 3000));
		}
	};
	const onSelfTest = async (name) => {
		const e = engines.get(name);
		if (!e) throw new Error(`${name} is not running; start it first`);
		let toolCalling = false, detail = "";
		try {
			const res = await fetch(`http://127.0.0.1:${e.port}/v1/chat/completions`, {
				method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(120_000),
				body: JSON.stringify({
					model: servedId(name), max_tokens: 200,
					messages: [{ role: "user", content: "What is the weather in Paris? Use the tool." }],
					tools: [{ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }],
				}),
			});
			const j = await res.json().catch(() => ({}));
			toolCalling = Boolean(j?.choices?.[0]?.message?.tool_calls?.length);
			detail = toolCalling ? "called get_weather" : res.ok ? "answered without calling the tool" : `HTTP ${res.status}`;
		} catch (err) { detail = err.message; }
		saveProfiles(profilesFile, loadProfiles(profilesFile).map((p) => (p.name === name ? { ...p, toolCalling } : p)));
		return { toolCalling, detail };
	};

	// Code tasks in a git project get their own worktree and terrarium/<task> branch (SPEC §6.5).
	// Asset and research work (routes starting with Builder or Researcher) stays in the project folder:
	// binary files cannot merge, so their scope claim protects them instead.
	const prepareTask = async (task) => {
		const dir = store.state.office.projectDir || "";
		if (task.worktree) return task.worktree;
		const repo = await repoRoot(dir);
		if (!repo || ["Builder", "Researcher"].includes(task.route?.[0])) return dir || undefined;
		const wt = await startWorktree(repo, task.id, store.state.office.worktreeRoot ? { root: store.state.office.worktreeRoot } : {});
		store.append("task.updated", { id: task.id, patch: { worktree: wt.path, branch: wt.branch } }, "system");
		return wt.path;
	};

	// When a task with a worktree reaches Done: commit, rebase, run the check command, fast-forward.
	// A conflict or a failed check sends it back to its builder with the reason.
	const mergeQueue = createMergeQueue();
	ctx.effect(() => store.subscribe((state, ev) => {
		if (ev.type !== "task.handed_off") return;
		const t = state.tasks[ev.data?.id];
		if (!t || t.status !== "done" || !t.worktree || t.merged || t.competitionOf) return;
		const id = t.id;
		mergeQueue(async () => {
			const repo = await repoRoot(state.office.projectDir || "");
			if (!repo) return;
			const r = await mergeTask(repo, id, { path: t.worktree, check: state.office.checkCommand || "", message: `${id}: ${t.title}` });
			if (r.ok) {
				store.append("task.updated", { id, patch: { merged: true, worktree: null } }, "system");
				await afterMerge(repo, id, r);
			}
			else store.append("task.handed_off", { id, from: "Merge queue", result: "failed", note: `merge ${r.stage} failed: ${r.detail}`.slice(0, 1500) }, "system");
		}).catch((e) => {
			// a merge that crashes must not leave the task looking finished: block it with the reason
			console.warn(`terrarium merge ${id}: ${e.message}`);
			store.append("task.updated", { id, patch: { status: "blocked", summary: `Merge failed: ${String(e.stderr || e.message).trim().slice(0, 300)}` } }, "system");
		});
	}));

	// MCP: the terrarium_* tools for agents outside dsh. Staff tokens are per CLI run; the office token
	// (kept in mcp-token, so a configured agent keeps working across restarts) is for your own sessions.
	const toolDefs = new Map();
	const mcp = createMcp({ tools: toolDefs });
	const tokenFile = join(dir, "mcp-token");
	if (!fileExists(tokenFile)) writeFileSync(tokenFile, randomBytes(24).toString("base64url"));
	const officeToken = readFileSync(tokenFile, "utf8").trim();
	// Remote access for the phone app: its own long-lived token; listening on a non-loopback address
	// only happens when the office's remoteBind is set (takes effect when the host starts).
	const remoteFile = join(dir, "remote-token");
	if (!fileExists(remoteFile)) writeFileSync(remoteFile, randomBytes(32).toString("base64url"));
	const remoteToken = readFileSync(remoteFile, "utf8").trim();
	// GitHub webhook secret (SPEC §7.4): paste it into the repository's webhook settings
	const webhookFile = join(dir, "webhook-secret");
	if (!fileExists(webhookFile)) writeFileSync(webhookFile, randomBytes(24).toString("hex"));
	const webhookSecret = readFileSync(webhookFile, "utf8").trim();
	// the local API's own token (SPEC §9); the CLI and SDKs read this file, the UI uses dsh's bridge
	const apiTokenFile = join(dir, "api-token");
	if (!fileExists(apiTokenFile)) writeFileSync(apiTokenFile, randomBytes(24).toString("base64url"));
	const apiToken = readFileSync(apiTokenFile, "utf8").trim();
	// key for the Claude Code / Codex model endpoints; dsh reads it from this process's environment
	// dsh resolves a provider's apiKeyEnv through its credentials store (.credentials.yaml, then the
	// environment it launched with), so the key is stable in a file and saved into that store
	// one key per DSH_HOME (the credentials store is shared by every office there)
	const cliKeyFile = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "terrarium", "cli-key");
	mkdirSync(dirname(cliKeyFile), { recursive: true });
	if (!fileExists(cliKeyFile)) writeFileSync(cliKeyFile, randomBytes(24).toString("base64url"));
	const cliKey = readFileSync(cliKeyFile, "utf8").trim();
	process.env.TERRARIUM_CLI_KEY = cliKey;
	ctx.inject(["credentials"], (c) => {
		(async () => {
			const have = await c.credentials.resolve?.("TERRARIUM_CLI_KEY").catch(() => undefined);
			if (have?.value !== cliKey) await c.credentials.set("TERRARIUM_CLI_KEY", cliKey);
		})().catch((e) => console.warn(`terrarium: could not save the Claude Code / Codex endpoint key: ${e.message}`));
	});
	const cliModels = async (kind) => (kind === "codex" ? await listCodexModels() : CLAUDE_MODELS);
	mcp.issue(null, officeToken);
	// boss tools for trusted clients: a separate token (SPEC §9)
	const bossFile = join(dir, "mcp-boss-token");
	if (!fileExists(bossFile)) writeFileSync(bossFile, randomBytes(24).toString("base64url"));
	const bossToken = readFileSync(bossFile, "utf8").trim();
	mcp.issue(null, bossToken, { boss: true });
	const mcpUrl = (token) => `http://127.0.0.1:${port}/mcp/${token}`;
	const mcpFor = (staffId) => {
		const { token, revoke } = mcp.issue(staffId, "", { boss: ["Advisor", "Lead"].includes(store.state.staff[staffId]?.role) });
		return { url: mcpUrl(token), hookUrl: `http://127.0.0.1:${port}/hook/${token}`, revoke };
	};

	// One activity stream (SPEC §7.3) for hooked CLIs, outside sessions and native dsh sessions:
	// heartbeat, live activity, scope guard on writes, and the repeated-call stall check (SPEC §6.2).
	const lastBeat = new Map();
	const recent = new Map(); // staffId -> latest tool calls (newest last)
	const repeats = new Map(); // staffId -> { key, count }
	const REPEAT_WARN = 5, REPEAT_STOP = 8;
	const activity = (staffId, { phase, tool = "", args = {} }) => {
		if (Date.now() - (lastBeat.get(staffId) ?? 0) > 60_000) { lastBeat.set(staffId, Date.now()); store.append("staff.seen", { id: staffId }, staffId); }
		if (phase !== "pre" || !tool) return null;
		const task = Object.values(store.state.tasks).find((t) => t.assignee === staffId && t.status === "in_progress");
		const list = recent.get(staffId) ?? [];
		list.push({ ts: Date.now(), tool, taskId: task?.id ?? null, detail: String(writtenFiles(args)[0] ?? args?.command ?? args?.pattern ?? "").slice(0, 120) });
		recent.set(staffId, list.slice(-20));
		const key = `${tool}:${JSON.stringify(args ?? {}).slice(0, 2000)}`;
		const r = repeats.get(staffId);
		const count = r?.key === key ? r.count + 1 : 1;
		repeats.set(staffId, { key, count });
		if (count === REPEAT_WARN) runner?.send(staffId, `You have called ${tool} with the same arguments ${count} times. Step back: try something different, or hand off with what you know.`);
		if (count >= REPEAT_STOP && task) {
			repeats.delete(staffId);
			runner?.interrupt(staffId);
			store.append("task.updated", { id: task.id, patch: { status: "ready", assignee: null, summary: `Stalled: ${tool} repeated ${count} times with the same arguments; requeued for a fresh start.` } }, "system");
			return `Stopped: ${tool} repeated ${count} times. The task went back to the queue with your notes.`;
		}
		if (!task || !isWriteTool(tool)) return null;
		// writes stay inside the task's worktree (SPEC §9) and its scope (SPEC §5.4)
		const base = task.worktree || store.state.office.projectDir || "";
		for (const file of writtenFiles(args)) {
			const abs = /^([A-Za-z]:[\\/]|\/)/.test(file) || !base ? file : `${base}/${file}`;
			if (task.worktree && !abs.replace(/\\/g, "/").toLowerCase().startsWith(task.worktree.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "") + "/")) return `${file} is outside ${task.id}'s worktree (${task.worktree}). Work there.`;
			const reason = scopeViolation(task, abs, base);
			if (reason) return reason;
		}
		return null;
	};
	const onActivity = () => Object.fromEntries(recent);
	// Hook bridge: Claude Code / Codex / Oh My Pi events. Run tokens carry the staff id; the office token
	// (outside sessions you started yourself) names it in ?staff=.
	const onHook = (token, event, staffParam = "") => {
		const entry = mcp.tokens.get(token);
		if (!entry) return null;
		const staffId = entry.staffId ?? staffParam;
		if (!staffId || !store.state.staff[staffId]) return entry.staffId ? null : { decision: "allow" };
		const phase = event?.hook_event_name === "PreToolUse" ? "pre" : event?.hook_event_name === "PostToolUse" ? "post" : "beat";
		const reason = activity(staffId, { phase, tool: event?.tool_name, args: event?.tool_input });
		return reason ? { decision: "deny", reason } : { decision: "allow" };
	};
	// Native agents: the same events from dsh's tool pipeline (tools/pre-execute)
	const staffBySession = (exec) => {
		const sid = exec?.agent?.session?.id ?? exec?.agent?.sessionId;
		return sid ? Object.values(store.state.staff).find((x) => x.sessionId === sid) : undefined;
	};
	try {
		const ok = onPreExecute(ctx, ({ name, args, sessionId }) => {
			const staff = staffBySession({ agent: { sessionId } });
			return staff ? activity(staff.id, { phase: "pre", tool: name, args }) : null;
		});
		if (!ok) console.warn("terrarium: this dsh build has no tools/pre-execute; scope is checked on the diff at hand-off");
	} catch (e) { console.warn(`terrarium: native tool events unavailable (${e.message}); scope is checked on the diff at hand-off`); }

	// Hand-off diff check (every engine, hooks or not): a builder's changes must stay inside the scope.
	ctx.effect(() => store.subscribe((state, ev) => {
		if (ev.type !== "task.handed_off" || ev.data?.result !== "done" || ev.data?.from === "Merge queue") return;
		const t = state.tasks[ev.data.id];
		if (!t?.worktree || !t.scope?.length || t.stage !== 1 || t.builtBy !== ev.by) return;
		const id = t.id, scope = t.scope.filter((s) => !/^app:/i.test(s));
		mergeQueue(async () => {
			const repo = await repoRoot(state.office.projectDir || "");
			if (!repo || !t.worktree) return;
			const outside = (await changedFiles(repo, t.worktree)).filter((f) => !scopesOverlap([f], scope));
			if (outside.length) store.append("task.handed_off", { id, from: "Scope check", result: "failed", note: `edited outside scope (${scope.join(", ")}): ${outside.slice(0, 20).join(", ")}` }, "system");
		}).catch((e) => console.warn(`terrarium scope check ${id}: ${e.message}`));
	}));

	// After a merge (SPEC §6.5): run the check on the project itself; if main broke anyway, revert the
	// merge and reopen the task as P0. Then rebase waiting branches whose scope the merge touched, and
	// tell people working in such a scope (their worktree is theirs while they work).
	const afterMerge = async (repo, id, r) => {
		const check = store.state.office.checkCommand || "";
		if (check.trim()) {
			const main = await checkMain(repo, check);
			if (!main.ok) {
				await revertRange(repo, r.before, r.after).catch((e) => console.warn(`terrarium revert ${id}: ${e.message}`));
				store.append("task.updated", { id, patch: { status: "ready", priority: 0, merged: false, assignee: store.state.tasks[id]?.builtBy ?? null, summary: `merged, but the project's check failed on ${r.target}, so the merge was reverted: ${main.output.slice(-300)}` } }, "system");
				return;
			}
		}
		const touched = await filesIn(repo, r.before, r.after);
		if (!touched.length) return;
		for (const t of Object.values(store.state.tasks)) {
			if (!t.worktree || t.id === id || !t.scope?.length) continue;
			if (!touched.some((f) => scopesOverlap([f], t.scope.filter((s) => !/^app:/i.test(s))))) continue;
			if (t.status === "in_progress" && t.assignee) {
				store.append("message.added", { id: store.nextId("M"), to: t.assignee, text: `${id} just merged changes in ${t.id}'s scope (${touched.slice(0, 5).join(", ")}). Rebase ${t.branch} onto ${r.target} before handing off.` }, "system");
			} else if (["ready", "blocked"].includes(t.status)) {
				const ok = await rebaseWorktree(repo, t.worktree);
				if (!ok) store.append("task.updated", { id: t.id, patch: { summary: `rebase onto ${r.target} after ${id} conflicted; resolve it when you pick this up` } }, "system");
			}
		}
	};

	// Competitions (SPEC §6.6): a task with `competitors: N` becomes N entries that run side by side in
	// their own worktrees (without the final review stage); when all have finished, the user (or a manager)
	// picks the winner, which alone is merged.
	const startCompetition = (t) => {
		const n = Math.min(5, Math.max(2, Number(t.competitors) || 0));
		const route = t.route.length > 1 ? t.route.slice(0, -1) : t.route;
		const ids = [];
		for (let k = 1; k <= n; k++) {
			const id = store.nextId("T");
			ids.push(id);
			store.append("task.created", {
				id, title: `${t.title} (entry ${k} of ${n})`, description: t.description, priority: t.priority, role: t.role,
				route, scope: t.scope, dependsOn: t.dependsOn, budgetMin: t.budgetMin, status: "ready", competitionOf: t.id,
				requirements: t.requirements.map((r) => ({ text: r.text, done: false, evidence: "" })),
			}, "system");
		}
		store.append("task.updated", { id: t.id, patch: { status: "blocked", summary: `competition: ${ids.join(", ")}` } }, "system");
	};
	const pickOpen = (id) => Object.values(store.state.inbox).some((i) => i.kind === "pick" && i.taskId === id && i.answer === null);
	const pickWinner = (id, winner, by) => {
		const t = store.state.tasks[id];
		if (!t) throw new Error(`unknown task ${id}`);
		if (winner === "none") { store.append("task.updated", { id, patch: { status: "cancelled" } }, by); return; }
		const w = store.state.tasks[winner];
		if (!w || w.competitionOf !== id) throw new Error(`${winner} is not an entry of ${id}`);
		store.append("competition.picked", { id, winner }, by);
		mergeQueue(async () => {
			const repo = await repoRoot(store.state.office.projectDir || "");
			const wt = store.state.tasks[winner]?.worktree;
			if (repo && wt) {
				const r = await mergeTask(repo, winner, { path: wt, check: store.state.office.checkCommand || "", message: `${id}: ${t.title} (${winner})` });
				if (!r.ok) { store.append("task.updated", { id, patch: { status: "blocked", summary: `winner ${winner} did not merge: ${r.stage}: ${r.detail}`.slice(0, 400) } }, "system"); return; }
				store.append("task.updated", { id: winner, patch: { merged: true, worktree: null } }, "system");
			}
			store.append("task.updated", { id, patch: { status: "done", summary: `winner: ${winner}` } }, "system");
			// losing entries are dropped: cancelled, worktree and branch removed
			for (const loser of Object.values(store.state.tasks).filter((x) => x.competitionOf === id && x.id !== winner)) {
				if (repo && loser.worktree) await removeWorktree(repo, loser.worktree, branchOf(loser.id)).catch((e) => console.warn(`terrarium: drop ${loser.id}: ${e.message}`));
				store.append("task.updated", { id: loser.id, patch: { status: "cancelled", worktree: null, branch: null, summary: `lost to ${winner}` } }, "system");
			}
		}).catch((e) => console.warn(`terrarium competition ${id}: ${e.message}`));
	};
	ctx.effect(() => store.subscribe((state, ev) => {
		const d = ev.data ?? {};
		// Inbox to the Advisor (office setting inboxTo): it hears about each new item and may answer it with
		// terrarium_answer; anything it leaves stays in the user's Inbox. Its own questions still go to the user.
		if (ev.type === "inbox.added" && state.office.inboxTo === "advisor") {
			const item = state.inbox[d.id] ?? Object.values(state.inbox).at(-1);
			if (item && state.staff[item.from]?.role !== "Advisor") {
				store.append("message.added", { to: "Advisor", text: `Inbox ${item.id} (${item.kind}${item.taskId ? ` on ${item.taskId}` : ""}) from ${state.staff[item.from]?.name ?? item.from}: ${item.text}${item.options?.length ? ` Options: ${item.options.join(" / ")}.` : ""} Answer it with terrarium_answer, or leave it for the user if it spends money, publishes, or needs credentials or a decision only they can make.` }, "system");
			}
		}
		if (ev.type === "task.created" && state.tasks[d.id]?.competitors > 1 && !state.tasks[d.id].competitionOf && state.tasks[d.id].status !== "proposed") startCompetition(state.tasks[d.id]);
		if (ev.type === "inbox.answered" && state.inbox[d.id]?.kind === "mcp_import" && /^import$/i.test(String(d.answer).trim())) {
			const ops = importOps(Object.keys(mcpFound).length ? mcpFound : findServers({ projectDir: state.office.projectDir || "" }));
			if (ops.length && settingsService) mutateMcp(settingsService, ops).catch((e) => console.warn(`terrarium: MCP import: ${e.message}`));
		}
		if (ev.type === "inbox.answered" && state.inbox[d.id]?.kind === "signoff") {
			const t = state.tasks[state.inbox[d.id].taskId];
			if (t?.competitors > 1 && t.status === "ready" && !Object.values(state.tasks).some((e) => e.competitionOf === t.id)) startCompetition(t);
		}
		if (ev.type === "inbox.answered" && state.inbox[d.id]?.kind === "pick") {
			const item = state.inbox[d.id];
			try { pickWinner(item.taskId, String(d.answer).trim(), ev.by); } catch (e) { console.warn(`terrarium pick: ${e.message}`); }
		}
		// every entry finished: ask for the pick once
		const entry = state.tasks[d.id];
		if (entry?.competitionOf && (entry.status === "done" || entry.status === "cancelled")) {
			const orig = state.tasks[entry.competitionOf];
			const entries = Object.values(state.tasks).filter((e) => e.competitionOf === orig?.id);
			if (orig && !orig.winner && orig.status === "blocked" && entries.every((e) => e.status === "done" || e.status === "cancelled") && !pickOpen(orig.id)) {
				const finished = entries.filter((e) => e.status === "done");
				store.append("inbox.added", {
					id: store.nextId("I"), kind: "pick", taskId: orig.id, from: "system", answer: null, createdAt: Date.now(),
					text: finished.length ? `Pick the winner of ${orig.id} "${orig.title}" (each entry's full record is on its task).` : `No entry of ${orig.id} finished. Cancel it?`,
					options: [...finished.map((e) => e.id), "none"],
				}, "system");
			}
		}
	}));

	// Handbook tidy-up (SPEC §6.7): once a day, exact duplicate notes (same section and text) are removed.
	// Nightly tidy-up (SPEC §6.7): duplicates (same words, any case or punctuation) are merged into the
	// newest line; near-duplicates are proposed to the Advisor, who merges them with terrarium_edit_note.
	const tidyHandbook = () => {
		const words = (t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
		const seen = new Set();
		for (const n of [...store.state.notes].reverse()) {
			const key = `${n.section}|${words(n.text)}`;
			if (seen.has(key)) store.append("note.removed", { id: n.id }, "system");
			else seen.add(key);
		}
		const notes = store.state.notes;
		const set = (t) => new Set(words(t).split(" ").filter((w) => w.length > 2));
		const pairs = [];
		for (let i = 0; i < notes.length; i++) for (let j = i + 1; j < notes.length; j++) {
			if (notes[i].section !== notes[j].section) continue;
			const a = set(notes[i].text), b = set(notes[j].text);
			const shared = [...a].filter((w) => b.has(w)).length;
			if (a.size && b.size && shared / (a.size + b.size - shared) >= 0.6) pairs.push(`${notes[i].id} "${notes[i].text}" / ${notes[j].id} "${notes[j].text}"`);
		}
		if (pairs.length) store.append("message.added", { to: "Advisor", text: `Handbook tidy-up: these lines look alike. Merge each pair into one (terrarium_edit_note: rewrite one, remove the other) or leave them:\n${pairs.slice(0, 15).join("\n")}` }, "system");
	};

	// The runner needs dsh's session controller; without it the office still works with self-joined agents.
	let runner = null;
	withSessions(ctx, (sctx) => {
		sctx.effect(() => {
			settingsService = service(sctx, "settings");
			runner = createRunner({
				store, controller: sessionApi(sctx.sessionController, service(sctx, "agentDefaultModel")), agents: service(sctx, "agents"),
				log: (m) => console.warn(m),
				getProfiles: () => loadProfiles(profilesFile), prepareTask, mcpFor, tokenMeter: service(sctx, "tokenMeter"),
				permissionPresets: { set: (session, mode) => applyPermission(service(sctx, "permissionPresets"), session, mode) }, runText,
			});
			syncProviders();
			runner.reconcile();
			return () => { runner.dispose(); runner = null; settingsService = null; };
		});
	});
	const needRunner = () => {
		if (!runner) throw new Error("dsh's session controller is not available in this profile, so Terrarium cannot start agents");
		return runner;
	};
	const onCatalog = async () => {
		const raw = service(ctx, "sessionController");
		const controller = raw ? sessionApi(raw) : null;
		const catalog = controller ? await controller.modelCatalog() : { groups: [], default: null, failures: [] };
		const agentsGroup = loadProfiles(profilesFile).filter((p) => p.kind === "agent" && ["claude-code", "codex"].includes(p.agent))
			.map((p) => ({ id: p.name, name: `${p.name} (${p.agent === "codex" ? "Codex" : "Claude Code"})` }));
		// Claude Code's and Codex's own models, run as CLI staff with no Models-page entry (agent/<cli>:<model>)
		const cli = (kind, label, models) => ({ id: "agent", name: label, models: [{ id: `${kind}:default`, name: `${label} default` }, ...models.map((m) => ({ id: `${kind}:${m.id}`, name: `${label} · ${m.name}` }))] });
		const groups = [...catalog.groups,
			...(agentsGroup.length ? [{ id: "agent", name: "Agents (CLI)", models: agentsGroup }] : []),
			cli("claude-code", "Claude Code", CLAUDE_MODELS),
			cli("codex", "Codex", await listCodexModels())];
		return { ...catalog, groups };
	};

	const warned = new Set(); // 80% heads-ups already sent (task:budget); a restart may repeat one, which is harmless
	const memo = {};
	ctx.effect(() => store.subscribe((_state, ev) => {
		if (ev.type !== "task.handed_off" || ev.data?.result !== "failed") return;
		queueMicrotask(() => {
			for (const [type, data] of superviseActions(store.state, Date.now(), { live: runner?.busy })) {
				if ((type === "task.updated" && data.id === ev.data.id && "escalated" in (data.patch ?? {})) || (type === "message.added" && data.taskId === ev.data.id)) store.append(type, data, "system");
			}
		});
	}));
	let tidiedOn = "";
	const supervise = () => {
		try {
			restartWhenFree();
			autoEngines();
			runner?.routines(Date.now(), memo);
			const today = new Date().toISOString().slice(0, 10);
			if (tidiedOn !== today) { tidiedOn = today; tidyHandbook(); }
		} catch (e) { console.warn(`terrarium routines: ${e.message}`); }
		try {
			for (const [type, data] of superviseActions(store.state, Date.now(), { live: runner?.busy })) {
				if (type === "warn") {
					const key = `${data.taskId}:${data.budgetMin}`;
					if (!warned.has(key) && data.staffId) { warned.add(key); runner?.send(data.staffId, `${data.taskId} has used 80% of its ${data.budgetMin} min budget. Aim to hand off soon.`); }
					continue;
				}
				if (type === "wrap_up") { if (data.staffId) runner?.send(data.staffId, `${data.taskId} is over its time budget. Wrap up: hand off what works with terrarium_hand_off and note what is left.`); continue; }
				if (type === "inbox.added") inbox(data, "system");
				else store.append(type, data, "system");
			}
		} catch (e) { console.warn(`terrarium supervisor: ${e.message}`); }
	};

	let currentApi = null;
	ctx.effect(() => {
		const api = createApi({
			store, profiles: profilesFile, docs, port, origins: parseList(val(config.webOrigins)), onModelAction, onSetEnv: setUserEnv,
			onModelsSaved: async () => {
				await syncProviders(); noteChangedEngines(); restartWhenFree();
				// running engines that were never tested get their self-test now
				for (const p of loadProfiles(profilesFile)) if (engines.has(p.name) && p.toolCalling === undefined && !pendingRestart.has(p.name)) selfTestWhenReady(p.name);
			}, onCatalog, onOpenStaff: (id) => needRunner().open(id),
			onModelStatus, onSelfTest,
			mcp, officeMcpUrl: mcpUrl(officeToken), bossMcpUrl: mcpUrl(bossToken), onHook, onActivity,
			remoteToken, remoteBind: store.state.office.remoteBind || "", webhookSecret, apiToken, cliKey, cliModels, ...(config.offices ? { offices: config.offices } : {}),
		});
		api.ready.catch((e) => console.warn(`terrarium: API did not start on port ${port}: ${e.message}`));
		currentApi = api;
		return () => { currentApi = null; return api.close(); };
	});
	// The UI's way in (SPEC §8.2): POST /api/terrarium on dsh's own /api bridge, which the desktop app
	// and the dsh web client (phone, over remote access) already reach with dsh's authentication.
	if (!registerBridge(ctx, async (envelope) => {
		if (!currentApi) return { status: 503, body: { error: "Terrarium is starting" } };
		const [status, payload] = await currentApi.bridge(envelope);
		return { status, body: payload };
	})) console.warn("terrarium: dsh's connection service is missing; the UI falls back to the local API");
	ctx.effect(() => {
		const timer = setInterval(supervise, SUPERVISE_MS);
		return () => clearInterval(timer);
	});
	// Capability probe (SPEC §3.2): what this dsh profile offers; the UI warns when agents cannot start.
	ctx.effect(() => {
		const t = setTimeout(() => store.append("health.checked", {
			services: probe(ctx),
		}, "system"), 3000);
		return () => clearTimeout(t);
	});
	ctx.effect(() => () => { for (const id of [...engines.keys()]) stopEngine(id); });

	const defineTool = await loadDefineTool();
	const tool = (toolName, description, parameters, run) => {
		const safe = async (args) => { try { return await run(args); } catch (e) { return `error: ${e.message}`; } };
		toolDefs.set(toolName, { description, parameters, run: safe });
		return registerTool(toolName, description, parameters, run);
	};
	const registerTool = (toolName, description, parameters, run) => dshRegister(ctx, defineTool({
		name: toolName,
		description,
		parameters,
		output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
		async execute(args) {
			try { return await run(args); } catch (e) { return `error: ${e.message}`; }
		},
	}));

	// Every tool that names a staff member stamps lastSeen through this.
	const staffOf = (id) => {
		if (!Object.hasOwn(store.state.staff, id)) throw new Error(`unknown staffId ${id}; call terrarium_join first`);
		// heartbeats are written at most once a minute: one event per tool call would bloat the log
		if (Date.now() - (store.state.staff[id].lastSeen ?? 0) >= 60_000) store.append("staff.seen", { id }, id);
		return store.state.staff[id];
	};
	const taskOf = (id) => {
		if (!Object.hasOwn(store.state.tasks, id)) throw new Error(`unknown taskId ${id}`);
		return store.state.tasks[id];
	};
	// Role-based access: every agent action is checked against access.js before it is written.
	const allow = (staffId, action, task) => {
		if (!can(store.state, staffId, action, task)) throw new Error(`not allowed: ${action}${task ? ` on ${task.id}` : ""} for your role`);
	};
	const STAFF_ID = { type: "string", required: true, description: "your staff id from terrarium_join" };
	const TASK_ID = { type: "string", required: true, description: "task id, e.g. T-12" };
	// optional = no `required` key: dsh rejects `required: false` ("must be true when present")
	const opt = (type, description) => ({ type, description });

	tool("terrarium_join", "Join the office with a name and a role. Re-uses the staff member with that name. Returns your staff id.", {
		name: { type: "string", required: true, description: "your name, e.g. Coder 1" },
		role: { type: "string", required: true, description: "role name, e.g. Coder or Tester" },
	}, ({ name: who, role: roleName }) => {
		const roles = store.state.roles;
		const nm = String(who ?? "").trim();
		if (!nm) throw new Error("name is empty");
		if (!Object.hasOwn(roles, roleName)) throw new Error(`unknown role ${roleName}; roles: ${Object.keys(roles).join(", ")}`);
		let s = Object.values(store.state.staff).find((x) => x.name.toLowerCase() === nm.toLowerCase());
		if (!s) {
			const id = store.nextId("S");
			const advisor = roleName === "Advisor" ? null : Object.values(store.state.staff).find((x) => x.role === "Advisor");
			store.append("staff.hired", { id, name: nm, role: roleName, engine: "", model: roles[roleName].model ?? "", reportsTo: advisor?.id ?? null }, "system");
			s = store.state.staff[id];
		}
		return `You are ${s.name} (${s.id}), role ${s.role}.\n${store.state.roles[s.role]?.description ?? ""}\nNext: call terrarium_next_task with staffId ${s.id}.`;
	});

	tool("terrarium_next_task", "Claim the best task you can start now. Returns its brief, or says there is nothing for you.", {
		staffId: STAFF_ID,
	}, async ({ staffId }) => {
		const me = staffOf(staffId);
		if (store.state.office.stopped) return "The office is stopped. Wait for a resume.";
		const mine = Object.values(store.state.tasks).filter((t) => t.assignee === staffId && t.status === "in_progress");
		if (mine.length >= (me.capacity ?? 1)) {
			return `You already have ${mine[0].id} in progress. Finish it with terrarium_hand_off before taking more.\n\n${brief(store.state, mine[0].id, staffId)}`;
		}
		const task = pickNext(store.state, staffId);
		if (!task) return "Nothing for you now. Try again later.";
		store.append("task.claimed", { id: task.id, staffId }, staffId);
		store.append("staff.updated", { id: staffId, status: "working" }, staffId);
		const workdir = await prepareTask(store.state.tasks[task.id]);
		return brief(store.state, task.id, staffId, { workdir });
	});

	tool("terrarium_progress", "Record where a task stands: done / left / tried are short lines others read in the brief; detail goes only into the full record.", {
		staffId: STAFF_ID,
		taskId: TASK_ID,
		done: opt("string", "what is done, one line"),
		left: opt("string", "what is left, one line"),
		tried: opt("string", "what you tried that did not work, one line"),
		detail: opt("string", "longer notes for the full record (optional)"),
	}, ({ staffId, taskId, done = "", left = "", tried = "", detail = "" }) => {
		staffOf(staffId);
		const t = taskOf(taskId);
		allow(staffId, "work", t);
		store.append("task.progress", { id: taskId, done, left, tried, detail }, staffId);
		return "progress saved";
	});

	tool("terrarium_check", "Tick or untick one requirement of a task, with evidence. index is 0-based, as in the brief.", {
		staffId: STAFF_ID,
		taskId: TASK_ID,
		index: { type: "number", required: true, description: "requirement index, 0-based" },
		done: { type: "string", required: true, description: "true or false" },
		evidence: opt("string", "what proves it"),
	}, ({ staffId, taskId, index, done, evidence = "" }) => {
		staffOf(staffId);
		const t = taskOf(taskId);
		allow(staffId, "work", t);
		const i = Number(index);
		if (!Number.isInteger(i) || i < 0 || i >= t.requirements.length) throw new Error(`no requirement ${index} on ${taskId}`);
		const on = parseBool(done);
		store.append("task.checked", { id: taskId, index: i, done: on, evidence }, staffId);
		return `requirement ${i} ${on ? "ticked" : "unticked"}`;
	});

	tool("terrarium_hand_off", "Finish your stage of a task. done or passed moves it to the next role; failed sends it back to you; blocked or needs_user stops it.", {
		taskId: TASK_ID,
		staffId: STAFF_ID,
		result: { type: "string", required: true, description: "done | passed | failed | blocked | needs_user" },
		note: { type: "string", required: true, description: "one line for the next person: where it stands (becomes the task summary)" },
		report: opt("string", "full report for the record: what you did, decisions, files, commands, results (required for failed, blocked, needs_user)"),
		evidence: opt("string", "what proves the result (test output, logs)"),
		to: opt("string", "hand it to this person (staff id) instead of the next role's queue"),
	}, ({ taskId, staffId, result, note = "", report = "", evidence = "", to = "" }) => {
		const s = staffOf(staffId);
		const t = taskOf(taskId);
		if (t.assignee !== staffId) throw new Error(`${taskId} is not assigned to you`);
		allow(staffId, "work", t);
		if (!RESULTS.includes(result)) throw new Error(`result must be one of ${RESULTS.join(", ")}`);
		// SPEC §5.4: hand-off results must carry their required fields
		if (!String(note).trim()) throw new Error("note is required: one line for the next person");
		if (["failed", "blocked", "needs_user"].includes(result) && !String(report).trim()) throw new Error(`report is required for ${result}: what broke or what is missing, and how to reproduce`);
		const recipient = to ? store.state.staff[to] : null;
		if (to && !recipient) throw new Error(`unknown staff ${to}`);
		store.append("task.handed_off", { id: taskId, from: s.role, result, note, report, evidence }, staffId);
		const after = store.state.tasks[taskId];
		if (recipient && after.status === "ready") {
			if (!canTake(recipient, after, store.state.roles)) throw new Error(`${recipient.name} cannot take the ${after.route[after.stage]} stage; it went to that role's queue instead`);
			store.append("task.updated", { id: taskId, patch: { assignee: recipient.id } }, staffId);
		}
		const stillBusy = Object.values(store.state.tasks).some((x) => x.assignee === staffId && x.status === "in_progress");
		if (!stillBusy) store.append("staff.updated", { id: staffId, status: "idle" }, staffId);
		return `${taskId}: ${result} handed off`;
	});

	tool("terrarium_ask", "Ask the user a question. With a taskId, that task waits as needs_user until they answer.", {
		staffId: STAFF_ID,
		text: { type: "string", required: true, description: "the question" },
		taskId: opt("string", "task this is about, if any"),
		options: opt("string", "answer choices as a JSON array of short strings (a comma list also works; commas inside brackets stay in one choice)"),
	}, ({ staffId, taskId = "", text, options = "" }) => {
		staffOf(staffId);
		if (taskId) allow(staffId, "work", taskOf(taskId));
		if (!String(text ?? "").trim()) throw new Error("text is empty");
		inbox({ kind: "question", taskId: taskId || null, from: staffId, text: text.trim(), options: parseList(options), answer: null, createdAt: Date.now() }, staffId);
		if (taskId) store.append("task.updated", { id: taskId, patch: { status: "needs_user" } }, staffId);
		return "question sent; the user answers in the Inbox";
	});

	tool("terrarium_create_task", "Create a task. When the sign-off gate is on, it waits as proposed until the user approves it.", {
		staffId: STAFF_ID,
		title: { type: "string", required: true, description: "short title" },
		description: opt("string", "what and why"),
		requirements: opt("string", "one requirement per line"),
		priority: opt("number", "0 urgent to 3 low, default 2"),
		role: opt("string", "role that takes the first stage"),
		dependsOn: opt("string", "task ids, comma list"),
			scope: opt("string", "paths or app:X entries, comma list"),
			waitFor: opt("string", "true = delegate: your current task waits for this one and comes back to you when it is done"),
		}, ({ staffId, title, description = "", requirements = "", priority = 2, role = "", dependsOn = "", scope = "", waitFor = "" }) => {
		staffOf(staffId);
		allow(staffId, "create_task");
		const titleText = String(title ?? "").trim();
		if (!titleText) throw new Error("title is empty");
		const p = Number(priority);
		if (!Number.isInteger(p) || p < 0 || p > 3) throw new Error("priority must be 0 to 3");
		const deps = parseList(dependsOn);
		for (const d of deps) if (!Object.hasOwn(store.state.tasks, d) && !Object.hasOwn(store.state.archived, d)) throw new Error(`unknown dependency ${d}`);
		const id = store.nextId("T");
		// sign-off gate (SPEC §6.3): on = every agent-made task waits; over_budget = only P0 work or once
		// today's spend passes 80% of the cap; off = none
		const gate = store.state.office.gate;
		const cap = store.state.office.dailyBudgetUsd;
		const overBudget = Boolean(cap) && store.state.spend?.day === new Date().toISOString().slice(0, 10) && store.state.spend.usd >= 0.8 * cap;
		const status = gate === "on" || (gate === "over_budget" && (p === 0 || overBudget)) ? "proposed" : "ready";
		store.append("task.created", {
			id, title: titleText, description, requirements: parseRequirements(requirements), priority: p, role,
			dependsOn: deps, scope: parseList(scope), status, createdBy: staffId,
		}, staffId);
		if (status === "proposed") inbox({ kind: "signoff", taskId: id, from: staffId, text: `Sign off ${id}: ${titleText}`, options: ["approve", "reject"], answer: null, createdAt: Date.now() }, staffId);
		// delegate (SPEC §5.3): the caller's task waits on the new one and stays theirs
		if (parseBool(waitFor)) {
			const mine = Object.values(store.state.tasks).find((x) => x.assignee === staffId && x.status === "in_progress");
			if (mine) {
				store.append("task.updated", { id: mine.id, patch: { dependsOn: [...mine.dependsOn, id], status: "ready" } }, staffId);
				store.append("staff.updated", { id: staffId, status: "idle" }, staffId);
				return `created ${id} (${status}); ${mine.id} now waits for it and comes back to you when it is done`;
			}
		}
		return `created ${id} (${status})`;
	});

	tool("terrarium_add_note", "Add a line to the office handbook: commands, conventions, gotchas or decisions. Agents see the newest notes in their brief.", {
		staffId: STAFF_ID,
		section: { type: "string", required: true, description: "commands | conventions | gotchas | decisions" },
		text: { type: "string", required: true, description: "one line" },
		roles: opt("string", "only these roles may read it, comma list (default: everyone)"),
		scope: opt("string", "paths it is about, comma list; briefs for tasks on those paths show it first"),
	}, ({ staffId, section, text, roles = "", scope = "" }) => {
		staffOf(staffId);
		allow(staffId, "add_note");
		if (!SECTIONS.includes(section)) throw new Error(`section must be one of ${SECTIONS.join(", ")}`);
		if (!String(text ?? "").trim()) throw new Error("text is empty");
		store.append("note.added", { id: store.nextId("N"), section, text: text.trim(), roles: parseList(roles), scope: parseList(scope) }, staffId);
		return "noted";
	});

	tool("terrarium_read_long", "Read the full record of a task: every step, report and piece of evidence so far. Paged; use outline first on long tasks.", {
		staffId: STAFF_ID,
		taskId: TASK_ID,
		outline: opt("string", "true = only the list of entry headings"),
		section: opt("string", "only entries whose heading contains this, e.g. handed off, progress, checked"),
		offset: opt("number", "character offset of the page, from the previous read"),
	}, ({ staffId, taskId, outline = "", section = "", offset = 0 }) => {
		staffOf(staffId);
		const live = store.state.tasks[taskId];
		const archived = store.state.archived[taskId];
		if (!live && !archived) throw new Error(`unknown taskId ${taskId}`);
		// archived stubs no longer carry an assignee, so only managers may open their record
		const ok = live ? can(store.state, staffId, "read_long", live) : can(store.state, staffId, "edit_task");
		if (!ok) throw new Error("not allowed: you can only read the full record of tasks you work on");
		if (parseBool(outline)) return docs.outline(taskId).join("\n") || "(empty)";
		const page = docs.read(taskId, { offset: Number(offset) || 0, section });
		return page.text + (page.more ? `\n\n[more: call again with offset ${page.offset + page.text.length} of ${page.total}]` : "");
	});

	// unread messages for an agent, marked read once shown
	const unreadFor = (staffId, v) => {
		const list = Object.values(v.messages ?? {}).filter((m) => !m.read && m.from !== staffId && messageFor(store.state, staffId, m));
		for (const m of list) store.append("message.read", { id: m.id }, staffId);
		return list.length ? ["Messages for you:", ...list.map((m) => `${m.id} from ${store.state.staff[m.from]?.name ?? m.from}: ${m.text}`)] : [];
	};

	tool("terrarium_overview", "One line per open task you are allowed to see, plus who is doing what. Cheap: use it instead of asking around.", {
		staffId: STAFF_ID,
	}, ({ staffId }) => {
		staffOf(staffId);
		const v = view(store.state, staffId);
		const P = ["P0", "P1", "P2", "P3"];
		const tasks = Object.values(v.tasks)
			.filter((t) => t.status !== "done" && t.status !== "cancelled")
			.sort((a, b) => a.priority - b.priority)
			.slice(0, 60)
			.map((t) => `${t.id} ${P[t.priority] ?? ""} ${t.route ? column(t) : t.status} ${t.assignee ? v.staff[t.assignee]?.name ?? t.assignee : "-"}: ${t.title}${t.summary ? ` — ${t.summary}` : ""}`);
		const staff = Object.values(v.staff).map((s) => `${s.name} (${s.role}): ${s.status}`);
		const open = Object.values(v.inbox).filter((i) => i.answer === null).length;
		return [
			v.office.stopped ? "OFFICE STOPPED" : "",
			v.goal ? `Goal: ${v.goal.title}` : "",
			"Tasks:", ...(tasks.length ? tasks : ["(none visible to you)"]),
			"Staff:", ...staff,
			...(Object.keys(v.orders ?? {}).length ? ["Orders for you:", ...Object.values(v.orders).map((o) => `${o.id}: ${o.text}`)] : []),
			...unreadFor(staffId, v),
			open ? `Open questions for the user: ${open}` : "",
		].filter(Boolean).join("\n");
	});

	tool("terrarium_update_task", "Managers only: change a task's priority, assignee, status or requirements.", {
		staffId: STAFF_ID,
		taskId: TASK_ID,
		priority: opt("number", "0 urgent to 3 low"),
		assignee: opt("string", "staff id, or 'none' to unassign"),
		status: opt("string", "ready | blocked | cancelled"),
		requirements: opt("string", "full replacement list, one per line"),
		budgetMin: opt("number", "new time budget in minutes (e.g. to approve going past it)"),
	}, ({ staffId, taskId, priority, assignee, status, requirements, budgetMin }) => {
		staffOf(staffId);
		const t = taskOf(taskId);
		allow(staffId, "edit_task", t);
		const patch = {};
		if (priority !== undefined && priority !== "") {
			const p = Number(priority);
			if (!Number.isInteger(p) || p < 0 || p > 3) throw new Error("priority must be 0 to 3");
			patch.priority = p;
		}
		if (assignee) {
			if (assignee !== "none" && !Object.hasOwn(store.state.staff, assignee)) throw new Error(`unknown staff ${assignee}`);
			patch.assignee = assignee === "none" ? null : assignee;
		}
		if (status) {
			if (!["ready", "blocked", "cancelled"].includes(status)) throw new Error("status must be ready, blocked or cancelled");
			patch.status = status;
		}
		if (budgetMin !== undefined && budgetMin !== "") {
			const m = Number(budgetMin);
			if (!Number.isInteger(m) || m < 1 || m > 1440) throw new Error("budgetMin must be 1 to 1440");
			patch.budgetMin = m;
		}
		if (requirements) {
			allow(staffId, "edit_requirements", t);
			patch.requirements = parseRequirements(requirements);
		}
		if (!Object.keys(patch).length) throw new Error("nothing to change");
		store.append("task.updated", { id: taskId, patch }, staffId);
		return `${taskId} updated: ${Object.keys(patch).join(", ")}`;
	});

	tool("terrarium_order", "Managers only: give an order to a person (staff id), a role, or everyone ('all'). Native staff get it at once.", {
		staffId: STAFF_ID,
		to: { type: "string", required: true, description: "staff id, role name, or all" },
		text: { type: "string", required: true, description: "one clear instruction, with the reason" },
	}, ({ staffId, to, text }) => {
		staffOf(staffId);
		allow(staffId, "manage_staff");
		if (!String(text ?? "").trim()) throw new Error("text is empty");
		if (to !== "all" && !Object.hasOwn(store.state.staff, to) && !Object.hasOwn(store.state.roles, to)) throw new Error(`unknown recipient ${to}`);
		const id = store.nextId("O");
		store.append("order.added", { id, to, text: text.trim() }, staffId);
		return `order ${id} sent to ${to}`;
	});

	tool("terrarium_message", "Ask or tell someone something: a staff id, a role (any Researcher), 'lead' (your Lead), 'Advisor', 'all', or 'user' (replies to a message from the user). Questions that need the user's decision go through terrarium_ask instead.", {
		staffId: STAFF_ID,
		to: { type: "string", required: true, description: "staff id, role name, lead, Advisor, or all" },
		text: { type: "string", required: true, description: "the message" },
	}, ({ staffId, to, text }) => {
		const me = staffOf(staffId);
		if (!String(text ?? "").trim()) throw new Error("text is empty");
		let target = String(to ?? "").trim();
		if (target.toLowerCase() === "lead") {
			if (!me.reportsTo) throw new Error("you have no Lead; message the Advisor instead");
			target = me.reportsTo;
		}
		if (!["all", "Advisor", "user"].includes(target) && !Object.hasOwn(store.state.staff, target) && !Object.hasOwn(store.state.roles, target)) throw new Error(`unknown recipient ${target}`);
		const id = store.nextId("M");
		store.append("message.added", { id, to: target, text: text.trim() }, staffId);
		return `message ${id} sent to ${target}`;
	});

	tool("terrarium_save_role", "Managers only: create or update a role (a job description others are hired into), e.g. a procedure learned from finished work.", {
		staffId: STAFF_ID,
		name: { type: "string", required: true, description: "role name" },
		description: { type: "string", required: true, description: "what this role does, how, and what it never does" },
		permission: opt("string", "read-only or workspace-write (default workspace-write)"),
		canTake: opt("string", "stages it can take, comma list (e.g. build, test, review)"),
	}, ({ staffId, name, description, permission = "workspace-write", canTake = "" }) => {
		staffOf(staffId);
		allow(staffId, "manage_staff");
		if (!/^[A-Za-z][A-Za-z0-9 _-]{0,39}$/.test(String(name))) throw new Error("role name: letters, digits, space, _ or -");
		if (!["read-only", "workspace-write"].includes(permission)) throw new Error("permission must be read-only or workspace-write");
		store.append("role.saved", { ...(store.state.roles[name] ?? { reportsTo: "Advisor", model: "" }), name, description: String(description).trim(), permission, canTake: parseList(canTake) }, staffId);
		return `role ${name} saved`;
	});

	tool("terrarium_order_done", "Mark an order you were given as done.", {
		staffId: STAFF_ID,
		orderId: { type: "string", required: true, description: "order id, e.g. O-3" },
	}, ({ staffId, orderId }) => {
		const me = staffOf(staffId);
		const o = store.state.orders[orderId];
		if (!o) throw new Error(`unknown order ${orderId}`);
		if (!(o.to === "all" || o.to === staffId || o.to === me.role) && !can(store.state, staffId, "manage_staff")) throw new Error("that order is not addressed to you");
		store.append("order.done", { id: orderId }, staffId);
		return `${orderId} done`;
	});

	tool("terrarium_standup", "Advisor: post the stand-up the user reads in the Inbox (done, in progress, blocked and why, spend, what you need).", {
		staffId: STAFF_ID,
		text: { type: "string", required: true, description: "the stand-up, a few short lines" },
	}, ({ staffId, text }) => {
		staffOf(staffId);
		allow(staffId, "set_goal");
		if (!String(text ?? "").trim()) throw new Error("text is empty");
		store.append("standup.added", { text: text.trim() }, staffId);
		return "stand-up posted";
	});

	tool("terrarium_pick_winner", "Managers only: pick the winning entry of a competition task (or 'none' to cancel it).", {
		staffId: STAFF_ID,
		taskId: TASK_ID,
		winner: { type: "string", required: true, description: "entry task id, or none" },
	}, ({ staffId, taskId, winner }) => {
		staffOf(staffId);
		allow(staffId, "edit_task", taskOf(taskId));
		pickWinner(taskId, winner, staffId);
		return winner === "none" ? `${taskId} cancelled` : `${winner} wins ${taskId}`;
	});

	tool("terrarium_answer", "Managers only: answer an Inbox item (sign-off, question, budget) for the user, when the office sends the Inbox to you.", {
		staffId: STAFF_ID,
		itemId: { type: "string", required: true, description: "inbox item id, e.g. I-4" },
		answer: { type: "string", required: true, description: "one of its options, or a short answer" },
	}, ({ staffId, itemId, answer }) => {
		staffOf(staffId);
		allow(staffId, "answer_inbox");
		const item = store.state.inbox[itemId];
		if (!item) throw new Error(`unknown inbox item ${itemId}`);
		if (item.answer !== null && item.answer !== undefined) throw new Error(`${itemId} is already answered`);
		if (item.from === staffId) throw new Error("you cannot answer your own question; it waits for the user");
		if (!String(answer).trim()) throw new Error("answer is empty");
		store.append("inbox.answered", { id: itemId, answer: String(answer).trim().slice(0, 2000) }, staffId);
		return `${itemId} answered: ${answer}`;
	});

	tool("terrarium_edit_note", "Managers only: rewrite a handbook line, or remove it (empty text).", {
		staffId: STAFF_ID,
		noteId: { type: "string", required: true, description: "note id, e.g. N-4" },
		text: opt("string", "the new line; empty removes the note"),
	}, ({ staffId, noteId, text = "" }) => {
		staffOf(staffId);
		allow(staffId, "manage_staff");
		const n = store.state.notes.find((x) => x.id === noteId);
		if (!n) throw new Error(`unknown note ${noteId}`);
		store.append("note.removed", { id: noteId }, staffId);
		if (!String(text).trim()) return `${noteId} removed`;
		store.append("note.added", { section: n.section, text: String(text).trim(), roles: n.roles, scope: n.scope }, staffId);
		return `${noteId} rewritten as ${store.state.notes.at(-1).id}`;
	});

	// The same catalog the user's model picker shows, so managers can staff people on any of them.
	// Image → 3D (TRELLIS.2 on its Hugging Face Space): a textured GLB written into the task's folder.
	tool("terrarium_image_to_3d", "Turn one image (a file in your task folder, or an http(s) URL) into a textured 3D model (.glb) with Microsoft TRELLIS.2. Takes a minute or more. The image is sent to Hugging Face. Returns the path of the GLB.", {
		staffId: STAFF_ID,
		image: { type: "string", required: true, description: "image file path (relative to your task folder) or URL; one object, plain background works best" },
		output: opt("string", "where to save the .glb, relative to your task folder (default assets/3d/<image name>.glb)"),
		resolution: opt("string", "512, 1024 (default) or 1536; higher uses more of the daily GPU quota"),
	}, async ({ staffId, image, output = "", resolution = "1024" }) => {
		staffOf(staffId);
		const task = Object.values(store.state.tasks).find((t) => t.assignee === staffId && t.status === "in_progress");
		const base = task?.worktree || store.state.office.projectDir || "";
		if (!base) throw new Error("no task folder: set the office's project folder first");
		const inside = (p) => { const abs = resolvePath(base, p); if (relativePath(base, abs).startsWith("..") || isAbsolutePath(relativePath(base, abs))) throw new Error(`${p} is outside your task folder`); return abs; };
		const src = /^https?:\/\//i.test(image) ? image : inside(image);
		const name = (/^https?:\/\//i.test(image) ? new URL(image).pathname : image).split(/[\\/]/).pop().replace(/\.[^.]+$/, "") || "model";
		const out = inside(output || join("assets", "3d", `${name}.glb`));
		const r = await imageTo3d({ image: src, out, resolution: String(resolution) });
		return `Saved ${relativePath(base, r.out)} (${Math.round(r.bytes / 1024)} KB, ${r.seconds} s).`;
	});

	tool("terrarium_models", "List every model a staff member can run on (the same list as the user's model picker), one per line as provider/model. Use these values for model in terrarium_hire and terrarium_update_staff.", {
		staffId: STAFF_ID,
	}, async ({ staffId }) => {
		staffOf(staffId);
		const { groups = [] } = await onCatalog();
		const lines = groups.flatMap((g) => g.models.map((m) => `${g.id}/${m.id}  (${g.name}${m.name && m.name !== m.id ? `: ${m.name}` : ""})`));
		return lines.length ? `Blank = the harness default.\n${lines.join("\n")}` : "No model catalog available (only the harness default).";
	});

	tool("terrarium_hire", "Managers only: hire a staff member into a role (model blank = the role's default, then the harness default; pick one from terrarium_models).", {
		staffId: STAFF_ID,
		name: { type: "string", required: true, description: "their name, e.g. Coder 2" },
		role: { type: "string", required: true, description: "role name" },
		model: opt("string", "provider/model from terrarium_models, or blank"),
		reportsTo: opt("string", "staff id of their Lead (default: you)"),
	}, ({ staffId, name: nm, role, model = "", reportsTo = "" }) => {
		staffOf(staffId);
		allow(staffId, "manage_staff");
		if (!Object.hasOwn(store.state.roles, role)) throw new Error(`unknown role ${role}`);
		if (!String(nm ?? "").trim()) throw new Error("name is empty");
		const id = store.nextId("S");
		const r = store.state.roles[role];
		store.append("staff.hired", { id, name: String(nm).trim().slice(0, 60), role, engine: "", model: model || r.model || "", fallbackModel: r.fallbackModel || "", reportsTo: reportsTo || staffId }, staffId);
		return `hired ${nm} (${id}) as ${role}`;
	});

	tool("terrarium_update_staff", "Managers only: change someone's role, Lead, model or capacity, or pause / resume them.", {
		staffId: STAFF_ID,
		who: { type: "string", required: true, description: "their staff id" },
		role: opt("string", "new role"),
		reportsTo: opt("string", "staff id of their new Lead"),
		model: opt("string", "provider/model from terrarium_models"),
		capacity: opt("number", "tasks at once, 1 to 5"),
		paused: opt("string", "true or false"),
	}, ({ staffId, who, role, reportsTo, model, capacity, paused }) => {
		staffOf(staffId);
		allow(staffId, "manage_staff");
		if (!Object.hasOwn(store.state.staff, who)) throw new Error(`unknown staff ${who}`);
		const patch = {};
		if (role) { if (!Object.hasOwn(store.state.roles, role)) throw new Error(`unknown role ${role}`); patch.role = role; }
		if (reportsTo) { if (!Object.hasOwn(store.state.staff, reportsTo)) throw new Error(`unknown staff ${reportsTo}`); patch.reportsTo = reportsTo; }
		if (model !== undefined && model !== "") patch.model = model;
		if (capacity !== undefined && capacity !== "") { const c = Number(capacity); if (!Number.isInteger(c) || c < 1 || c > 5) throw new Error("capacity must be 1 to 5"); patch.capacity = c; }
		if (paused !== undefined && paused !== "") patch.paused = parseBool(paused);
		if (!Object.keys(patch).length) throw new Error("nothing to change");
		store.append("staff.updated", { id: who, ...patch }, staffId);
		return `${who} updated: ${Object.keys(patch).join(", ")}`;
	});

	tool("terrarium_let_go", "Managers only: let someone go. Their tasks return to the queue with notes and history.", {
		staffId: STAFF_ID,
		who: { type: "string", required: true, description: "their staff id" },
	}, ({ staffId, who }) => {
		staffOf(staffId);
		allow(staffId, "manage_staff");
		if (!Object.hasOwn(store.state.staff, who)) throw new Error(`unknown staff ${who}`);
		if (who === staffId) throw new Error("you cannot let yourself go");
		runner?.interrupt(who);
		store.append("staff.left", { id: who }, staffId);
		return `${who} let go`;
	});

	tool("terrarium_leave", "Leave the office (outside sessions): your tasks return to the queue with their notes. Join again any time.", {
		staffId: STAFF_ID,
	}, ({ staffId }) => {
		staffOf(staffId);
		for (const t of Object.values(store.state.tasks)) {
			if (t.assignee === staffId && t.status === "in_progress") store.append("task.updated", { id: t.id, patch: { status: "ready", assignee: null } }, staffId);
		}
		store.append("staff.updated", { id: staffId, status: "off" }, staffId);
		return "you left; your tasks are back in the queue";
	});

	tool("terrarium_preempt", "Managers only: pause someone's P2/P3 task (saved, back to the queue) and give them a P0 now.", {
		staffId: STAFF_ID,
		who: { type: "string", required: true, description: "staff id of the person to free" },
		taskId: { type: "string", required: true, description: "the P0 task they should start" },
	}, ({ staffId, who, taskId }) => {
		staffOf(staffId);
		allow(staffId, "manage_staff");
		const p0 = taskOf(taskId);
		const person = store.state.staff[who];
		if (!person) throw new Error(`unknown staff ${who}`);
		if (p0.priority !== 0) throw new Error(`${taskId} is not P0`);
		if (p0.status !== "ready") throw new Error(`${taskId} is ${p0.status}, not ready`);
		if (!canTake(person, p0, store.state.roles)) throw new Error(`${person.name} cannot take ${taskId}`);
		const held = Object.values(store.state.tasks).filter((t) => t.assignee === who && t.status === "in_progress");
		if (held.some((t) => t.priority < 2)) throw new Error(`${person.name} is on P0/P1 work; only P2/P3 work is pre-empted`);
		runner?.interrupt(who);
		for (const t of held) store.append("task.updated", { id: t.id, patch: { status: "ready", assignee: null, summary: `Paused for ${taskId} (P0). ${t.summary ?? ""}`.slice(0, 400) } }, staffId);
		store.append("task.updated", { id: taskId, patch: { assignee: who } }, staffId);
		runner?.schedule();
		return `${person.name} paused ${held.map((t) => t.id).join(", ") || "nothing"} and starts ${taskId}`;
	});

	tool("terrarium_allow_scope", "Let a waiting task work in your task's scope at the same time (you own that scope and accept the overlap).", {
		staffId: STAFF_ID,
		taskId: { type: "string", required: true, description: "your in-progress task" },
		waiting: { type: "string", required: true, description: "the task waiting on your scope" },
	}, ({ staffId, taskId, waiting }) => {
		staffOf(staffId);
		const mine = taskOf(taskId);
		if (mine.assignee !== staffId && !can(store.state, staffId, "manage_staff")) throw new Error(`${taskId} is not yours`);
		const w = taskOf(waiting);
		store.append("task.updated", { id: waiting, patch: { scopeOk: [...new Set([...(w.scopeOk ?? []), taskId])] } }, staffId);
		runner?.schedule();
		return `${waiting} may now work alongside ${taskId}`;
	});

	tool("terrarium_set_goal", "Managers only: put up the goal progress bar for a set of tasks (or clear it with no title).", {
		staffId: STAFF_ID,
		title: opt("string", "goal title, e.g. Lobby v1; empty clears the bar"),
		taskIds: opt("string", "task ids, comma list"),
	}, ({ staffId, title = "", taskIds = "" }) => {
		staffOf(staffId);
		allow(staffId, "set_goal");
		if (!String(title).trim()) { store.append("goal.set", null, staffId); return "goal cleared"; }
		const ids = parseList(taskIds);
		for (const id of ids) if (!Object.hasOwn(store.state.tasks, id) && !Object.hasOwn(store.state.archived, id)) throw new Error(`unknown task ${id}`);
		store.append("goal.set", { title: String(title).trim(), taskIds: ids }, staffId);
		return `goal set: ${title} (${ids.length} tasks)`;
	});

	// For tests; apply() drops this so cordis gets nothing back.
	return { store, docs };
}
