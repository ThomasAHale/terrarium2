// Loopback JSON API for the Terrarium UI (CONTRACTS.md section 6).
// The Host check stops DNS rebinding. Writes need x-terrarium, which forces a CORS preflight
// that only loopback origins can pass.
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { handleChat } from "./cli-endpoint.js";
import { wouldCycle } from "./rules.js";
import { column, goalProgress } from "./dispatcher.js";
import { KEY_ENV, kindOf, loadProfiles, saveProfiles, validateProfile } from "./models.js";

const MAX_BODY = 256 * 1024;
// the desktop app renders from dsh-app://app; the web profile from a loopback http origin
// Only the desktop app's own origin by default. Any page on any local dev server could otherwise
// drive the API (and start programs through model profiles); the web profile adds its origin via config.
const APP_ORIGIN = "dsh-app://app";
const STATUSES = ["proposed", "ready", "in_progress", "blocked", "needs_user", "done", "failed", "cancelled"];
const CREATE_KEYS = ["title", "description", "priority", "role", "assignee", "route", "dependsOn", "scope", "budgetMin", "budgetUsd", "budgetTokens", "requirements", "competitors", "due", "attachments"];
const STAGE_RESULTS = ["done", "passed", "failed"];
const OK = { ok: true };

class HttpError extends Error {
	constructor(status, message) { super(message); this.status = status; }
}
const need = (cond, message, status = 400) => { if (!cond) throw new HttpError(status, message); };
const object = (b) => { need(b && typeof b === "object" && !Array.isArray(b), "JSON object expected"); return b; };
// Object.hasOwn, not a plain lookup: ids come from the URL, and "constructor" must not match.
const found = (map, id, what) => { need(Object.hasOwn(map, id), `no such ${what}`, 404); return map[id]; };

const str = (v, field, max, required = false) => {
	if (v === undefined || v === null) { need(!required, `${field} is required`); return ""; }
	need(typeof v === "string", `${field} must be a string`);
	const t = v.trim();
	need(!required || t.length > 0, `${field} is required`);
	need(t.length <= max, `${field} is longer than ${max} characters`);
	return t;
};
const int = (v, field, min, max) => {
	need(Number.isInteger(v) && v >= min && v <= max, `${field} must be an integer from ${min} to ${max}`);
	return v;
};
const strs = (v, field) => {
	if (v === undefined || v === null) return [];
	need(Array.isArray(v) && v.every((x) => typeof x === "string"), `${field} must be a list of strings`);
	return v.map((s) => s.trim()).filter(Boolean);
};
const reqs = (v) => {
	need(Array.isArray(v), "requirements must be a list");
	return v.map((r) => ({
		text: str(typeof r === "string" ? r : r?.text, "requirement text", 500, true),
		done: r?.done === true,
		evidence: str(r?.evidence, "evidence", 500),
	}));
};

// Validators for task fields. Each one throws HttpError on bad input.
function fieldsFor(store) {
	return {
		title: (v) => str(v, "title", 200, true),
		description: (v) => str(v, "description", 10000),
		priority: (v) => int(v, "priority", 0, 3),
		role: (v) => str(v, "role", 60),
		assignee: (v) => { if (v === null) return null; const id = str(v, "assignee", 60, true); need(Object.hasOwn(store.state.staff, id), `no staff member ${id}`); return id; },
		route: (v) => {
			need(Array.isArray(v) && v.length > 0, "route must be a non-empty list");
			const r = strs(v, "route");
			r.forEach((role) => need(Object.hasOwn(store.state.roles, role), `unknown role ${role} in route`));
			return r;
		},
		dependsOn: (v) => strs(v, "dependsOn").map((id) => { need(Object.hasOwn(store.state.tasks, id) || Object.hasOwn(store.state.archived, id), "no such task", 404); return id; }),
		scope: (v) => strs(v, "scope"),
		budgetMin: (v) => int(v, "budgetMin", 1, 1440),
		budgetUsd: (v) => { need(typeof v === "number" && v >= 0 && v <= 10_000, "budgetUsd must be a number of dollars"); return v; },
		budgetTokens: (v) => int(v, "budgetTokens", 0, 100_000_000),
		competitors: (v) => int(v, "competitors", 0, 5),
		due: (v) => (v === null ? null : int(v, "due", 0, 8.64e15)),
		attachments: (v) => {
			need(Array.isArray(v) && v.length <= 20, "attachments must be a list of up to 20");
			return v.map((a) => ({ name: str(a?.name, "attachment name", 120, true), ref: str(a?.ref, "attachment link or path", 1000, true) }));
		},
		requirements: reqs,
		status: (v) => { need(STATUSES.includes(v), `status must be one of ${STATUSES.join(", ")}`); return v; },
	};
}
const pick = (F, body, keys) => Object.fromEntries(keys.filter((k) => k in body).map((k) => [k, F[k](body[k])]));

// Bumped whenever the page and the host must change together; the page warns when they differ
// (DeepSeek Harness can keep an older host running in the background after an update).
export const BUILD = 4;
export const NOTE_SECTIONS = ["commands", "conventions", "gotchas", "decisions"];
export const OFFICE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;

export function createApi({ store, profiles, docs = null, port = 47900, origins = [], onModelAction = async () => {}, onSetEnv = async () => { throw new Error("saving keys is not available"); }, env = process.env,
	onModelsSaved = async () => {}, onCatalog = async () => ({ groups: [], default: null, failures: [] }),
	onOpenStaff = async () => { throw new Error("starting agents is not available"); },
		mcp = null, officeMcpUrl = "", onHook = () => null, remoteToken = "", remoteBind = "",
		onModelStatus = async () => ({}), onSelfTest = async () => { throw new Error("self-test is not available"); },
webhookSecret = "", onActivity = () => ({}), bossMcpUrl = "", apiToken = "", cliKey = "", cliModels = async () => [],
	offices = { list: () => ({ active: "default", offices: ["default"] }), switch: () => { throw new HttpError(400, "switching terrariums is not available here"); } } }) {
	const allowed = new Set([APP_ORIGIN, ...origins]);
	// `profiles` is the models.json path. With port 0 the OS picks one; read it from `api.port` after `ready`.
	let bound = port;
	const F = fieldsFor(store);
	const snapshot = () => {
		const s = store.state;
		return { build: BUILD, state: s, progress: goalProgress(s), columns: Object.fromEntries(Object.values(s.tasks).map((t) => [t.id, column(t)])) };
	};
	const cycleCheck = (id, deps) => need(!wouldCycle(store.state.tasks, id, deps), "dependency cycle");
	const staffOr404 = (id) => found(store.state.staff, id, "staff member");

	const routes = [
		// ?rev=<n>: 204 when nothing changed since revision n, so idle polling sends no body
		{ m: "GET", re: /^\/api\/state$/, fn: (_, __, q) => (q.get("rev") === String(store.state.rev) ? [204, null] : snapshot()) },
		{
			// Long layer for the task detail panel: one page of the task's full record.
			m: "GET", re: /^\/api\/tasks\/([^/]+)\/long$/, fn: ([id], _, q) => {
				need(Object.hasOwn(store.state.tasks, id) || Object.hasOwn(store.state.archived, id), "no such task", 404);
				if (!docs) return { text: "", offset: 0, total: 0, more: false };
				return docs.read(id, { offset: Math.max(0, Number(q.get("offset")) || 0), section: q.get("section") ?? "" });
			},
		},
		{
			m: "POST", re: /^\/api\/tasks$/, status: 201, fn: (_, b) => {
				object(b);
				need(typeof b.title === "string", "title is required");
				const id = store.nextId("T");
				const data = { ...pick(F, b, CREATE_KEYS), id, status: "ready", createdBy: "user" };
				cycleCheck(id, data.dependsOn ?? []);
				store.append("task.created", data, "user");
				return { task: store.state.tasks[id] };
			},
		},
		{
			m: "PATCH", re: /^\/api\/tasks\/([^/]+)$/, fn: ([id], b) => {
				object(b);
				found(store.state.tasks, id, "task");
				const patch = pick(F, b, Object.keys(F));
				need(Object.keys(patch).length > 0, "nothing to change");
				if (patch.dependsOn) cycleCheck(id, patch.dependsOn);
				store.append("task.updated", { id, patch }, "user");
				return { task: store.state.tasks[id] };
			},
		},
		{
			m: "POST", re: /^\/api\/inbox\/([^/]+)\/answer$/, fn: ([id], b) => {
				object(b);
				found(store.state.inbox, id, "inbox item");
				store.append("inbox.answered", { id, answer: str(b.answer, "answer", 2000, true) }, "user");
				return { item: store.state.inbox[id] };
			},
		},
		{
			// The user acting as a stage: pass it on, or send it back to its builder (SPEC §5.6 sign-off)
			m: "POST", re: /^\/api\/tasks\/([^/]+)\/handoff$/, fn: ([id], b) => {
				object(b);
				const t = found(store.state.tasks, id, "task");
				need(STAGE_RESULTS.includes(b.result), `result must be one of ${STAGE_RESULTS.join(", ")}`);
				need(!["done", "cancelled", "proposed"].includes(t.status), `${id} is ${t.status}`);
				store.append("task.handed_off", { id, from: "user", result: b.result, note: str(b.note, "note", 2000) }, "user");
				return { task: store.state.tasks[id] };
			},
		},
		{
			m: "PATCH", re: /^\/api\/office$/, fn: (_, b) => {
				object(b);
				const patch = {};
				if ("gate" in b) { need(["on", "off", "over_budget"].includes(b.gate), "gate must be on, off or over_budget"); patch.gate = b.gate; }
				if ("name" in b) patch.name = str(b.name, "name", 80);
				if ("projectDir" in b) patch.projectDir = str(b.projectDir, "projectDir", 500);
				if ("checkCommand" in b) patch.checkCommand = str(b.checkCommand, "checkCommand", 500);
				// the Team whiteboard: where each person's card sits ({ staffId: { x, y } }, merged into the saved layout; null removes one)
				if ("layout" in b) {
					object(b.layout);
					const next = { ...(store.state.office.layout ?? {}) };
					for (const [id, p] of Object.entries(b.layout)) {
						need(/^[A-Za-z0-9_-]{1,40}$/.test(id), "layout keys are staff ids");
						if (p === null) { delete next[id]; continue; }
						need(p && Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) < 1e5 && Math.abs(p.y) < 1e5, "layout positions are { x, y } numbers");
						next[id] = { x: Math.round(p.x), y: Math.round(p.y) };
					}
					need(Object.keys(next).length <= 500, "layout holds at most 500 cards");
					patch.layout = next;
				}
				if ("inboxTo" in b) { need(["user", "advisor"].includes(b.inboxTo), "inboxTo must be user or advisor"); patch.inboxTo = b.inboxTo; }
				if ("fullAccess" in b) { need(typeof b.fullAccess === "boolean", "fullAccess must be true or false"); patch.fullAccess = b.fullAccess; }
				if ("autoEngines" in b) { need(typeof b.autoEngines === "boolean", "autoEngines must be true or false"); patch.autoEngines = b.autoEngines; }
				if ("worktreeRoot" in b) patch.worktreeRoot = str(b.worktreeRoot, "worktreeRoot", 300);
				if ("providerLimit" in b) patch.providerLimit = int(b.providerLimit, "providerLimit", 1, 50);
				if ("remoteBind" in b) { patch.remoteBind = str(b.remoteBind, "remoteBind", 60); need(patch.remoteBind === "" || /^[0-9a-fA-F.:]+$/.test(patch.remoteBind), "remoteBind must be an IP address, e.g. your Tailscale IP or 0.0.0.0"); }
				if ("dailyBudgetUsd" in b) { need(typeof b.dailyBudgetUsd === "number" && b.dailyBudgetUsd >= 0, "dailyBudgetUsd must be a number"); patch.dailyBudgetUsd = b.dailyBudgetUsd; }
				need(Object.keys(patch).length > 0, "nothing to change");
				store.append("office.set", patch, "user");
				return { office: store.state.office };
			},
		},
		// Everything dsh can run: its own providers plus Terrarium's registered "tr-" entries.
		{ m: "GET", re: /^\/api\/catalog$/, fn: () => onCatalog() },
		// Pairing details for the phone app (remote access with a bearer token).
		{ m: "GET", re: /^\/api\/remote$/, fn: () => ({ enabled: Boolean(remoteToken && remoteBind), bind: remoteBind, port: bound, token: remoteToken }) },
		// How to connect your own Claude Code / Codex to this office (shown in the UI).
		{ m: "GET", re: /^\/api\/mcp$/, fn: () => ({ url: officeMcpUrl, bossUrl: bossMcpUrl }) },
		// live activity (SPEC §7.3): the latest tool calls per person, from hooks and native sessions
		{ m: "GET", re: /^\/api\/activity$/, fn: () => ({ activity: onActivity() }) },
		{
			// Start (or reuse) a staff member's own session; the UI opens it as a chat.
			m: "POST", re: /^\/api\/staff\/([^/]+)\/open$/, fn: async ([id]) => {
				found(store.state.staff, id, "staff member");
				let sessionId;
				try { sessionId = await onOpenStaff(id); } catch (e) { need(false, e.message); }
				return { sessionId };
			},
		},
		{
			m: "POST", re: /^\/api\/orders$/, status: 201, fn: (_, b) => {
				object(b);
				const to = str(b.to, "to", 60, true);
				need(to === "all" || Object.hasOwn(store.state.staff, to) || Object.hasOwn(store.state.roles, to), `unknown recipient ${to}`);
				const id = store.nextId("O");
				store.append("order.added", { id, to, text: str(b.text, "text", 500, true) }, "user");
				return { order: store.state.orders[id] };
			},
		},
		{
			m: "POST", re: /^\/api\/messages$/, status: 201, fn: (_, b) => {
				object(b);
				const to = str(b.to, "to", 60, true);
				need(["all", "Advisor"].includes(to) || Object.hasOwn(store.state.staff, to) || Object.hasOwn(store.state.roles, to), `unknown recipient ${to}`);
				const id = store.nextId("M");
				store.append("message.added", { id, to, text: str(b.text, "text", 1000, true) }, "user");
				return { message: store.state.messages[id] };
			},
		},
		{
			// roles are records the user edits (SPEC §4.2)
			m: "PUT", re: /^\/api\/roles\/([^/]+)$/, fn: ([name], b) => {
				object(b);
				need(/^[A-Za-z][A-Za-z0-9 _-]{0,39}$/.test(name), "role name: letters, digits, space, _ or -");
				need(!b.permission || ["read-only", "workspace-write"].includes(b.permission), "permission must be read-only or workspace-write");
				const role = {
					...(store.state.roles[name] ?? {}), name,
					description: str(b.description, "description", 4000),
					canTake: strs(b.canTake, "canTake"),
					permission: b.permission || store.state.roles[name]?.permission || "workspace-write",
					model: str(b.model, "model", 120),
					fallbackModel: str(b.fallbackModel, "fallbackModel", 120),
					effort: b.effort ? (need(["low", "medium", "high"].includes(b.effort), "effort must be low, medium or high"), b.effort) : "",
					agentMode: str(b.agentMode, "agentMode", 30),
					reportsTo: b.reportsTo === null ? null : str(b.reportsTo, "reportsTo", 60) || null,
				};
				store.append("role.saved", role, "user");
				return { role: store.state.roles[name] };
			},
		},
		{
			m: "DELETE", re: /^\/api\/roles\/([^/]+)$/, fn: ([name]) => {
				found(store.state.roles, name, "role");
				need(!Object.values(store.state.staff).some((s) => s.role === name), "someone still holds that role; change their role first");
				store.append("role.removed", { name }, "user");
				return OK;
			},
		},
		{
			// comments (SPEC §5.6): a history line on the task, visible to whoever works it next
			m: "POST", re: /^\/api\/tasks\/([^/]+)\/comments$/, status: 201, fn: ([id], b) => {
				object(b);
				found(store.state.tasks, id, "task");
				store.append("task.commented", { id, text: str(b.text, "text", 2000, true) }, "user");
				return { task: store.state.tasks[id] };
			},
		},
		{
			// "Make this a procedure" (SPEC §2.2, /skillify): the Advisor turns finished work into a reusable procedure
			m: "POST", re: /^\/api\/tasks\/([^/]+)\/procedure$/, fn: ([id]) => {
				const t = found(store.state.tasks, id, "task");
				const mid = store.nextId("M");
				store.append("message.added", { id: mid, to: "Advisor", text: `Turn ${id} "${t.title}" into a reusable procedure: read terrarium_read_long ${id}, then save the steps that will repeat as handbook notes (terrarium_add_note, section commands or conventions), or as a new role with terrarium_save_role if it is a job of its own. Tell me what you saved.` }, "user");
				return { message: store.state.messages[mid] };
			},
		},
		{ m: "POST", re: /^\/api\/orders\/([^/]+)\/done$/, fn: ([id]) => { found(store.state.orders, id, "order"); store.append("order.done", { id }, "user"); return OK; } },
		{
			m: "POST", re: /^\/api\/competitions\/([^/]+)\/pick$/, fn: ([id], b) => {
				object(b);
				found(store.state.tasks, id, "task");
				const winner = str(b.winner, "winner", 60, true);
				const item = Object.values(store.state.inbox).find((i) => i.kind === "pick" && i.taskId === id && i.answer === null);
				// answering the open pick question keeps one path for the decision (and its record)
				if (item) store.append("inbox.answered", { id: item.id, answer: winner }, "user");
				else need(false, "this competition is not waiting for a pick");
				return OK;
			},
		},
		// the handbook (SPEC §6.7): the user adds, edits and deletes lines too
		{
			m: "POST", re: /^\/api\/notes$/, status: 201, fn: (_, b) => {
				object(b);
				need(NOTE_SECTIONS.includes(b.section), `section must be one of ${NOTE_SECTIONS.join(", ")}`);
				store.append("note.added", { section: b.section, text: str(b.text, "text", 300, true), roles: b.roles === undefined ? [] : strs(b.roles, "roles"), scope: [] }, "user");
				return { note: store.state.notes.at(-1) };
			},
		},
		{
			// an edit is a new line in place of the old one (lines are append-only records)
			m: "PATCH", re: /^\/api\/notes\/([^/]+)$/, fn: ([id], b) => {
				object(b);
				const n = store.state.notes.find((x) => x.id === id);
				need(n, "no such note", 404);
				const section = b.section === undefined ? n.section : b.section;
				need(NOTE_SECTIONS.includes(section), `section must be one of ${NOTE_SECTIONS.join(", ")}`);
				const text = b.text === undefined ? n.text : str(b.text, "text", 300, true);
				store.append("note.removed", { id }, "user");
				store.append("note.added", { section, text, roles: n.roles ?? [], scope: n.scope ?? [] }, "user");
				return { note: store.state.notes.at(-1) };
			},
		},
		// terrariums (offices): list, switch, create. The host restarts on the chosen office.
		{ m: "GET", re: /^\/api\/offices$/, fn: () => offices.list() },
		{
			m: "POST", re: /^\/api\/offices\/switch$/, fn: (_, b) => {
				object(b);
				const name = str(b.name, "name", 40, true);
				need(offices.list().offices.includes(name), `no terrarium named ${name}`, 404);
				offices.switch(name);
				return { switching: name };
			},
		},
		{
			m: "POST", re: /^\/api\/offices$/, status: 201, fn: (_, b) => {
				object(b);
				const name = str(b.name, "name", 40, true);
				need(OFFICE_NAME.test(name), "a terrarium name uses letters, digits, space, - or _");
				need(!offices.list().offices.includes(name), `${name} already exists`);
				offices.switch(name);
				return { switching: name };
			},
		},
		{ m: "DELETE", re: /^\/api\/notes\/([^/]+)$/, fn: ([id]) => { need(store.state.notes.some((n) => n.id === id), "no such note", 404); store.append("note.removed", { id }, "user"); return OK; } },
		{ m: "POST", re: /^\/api\/stop$/, fn: () => { store.append("office.stop", {}, "user"); return OK; } },
		{ m: "POST", re: /^\/api\/resume$/, fn: () => { store.append("office.resume", {}, "user"); return OK; } },
		{
			m: "POST", re: /^\/api\/staff$/, status: 201, fn: (_, b) => {
				object(b);
				const role = str(b.role, "role", 60, true);
				need(Object.hasOwn(store.state.roles, role), `unknown role ${role}`);
				const id = store.nextId("S");
				// the role's default model and fallback apply when the hire names none (SPEC §4.2)
				const r = store.state.roles[role];
				store.append("staff.hired", {
					id, name: str(b.name, "name", 60, true), role, engine: str(b.engine, "engine", 40),
					model: str(b.model, "model", 120) || r.model || "", fallbackModel: r.fallbackModel || "",
				}, "user");
				return { staff: store.state.staff[id] };
			},
		},
		{
			m: "PATCH", re: /^\/api\/staff\/([^/]+)$/, fn: ([id], b) => {
				object(b);
				staffOr404(id);
				const patch = {};
				if ("role" in b) {
					patch.role = str(b.role, "role", 60, true);
					need(Object.hasOwn(store.state.roles, patch.role), `unknown role ${patch.role}`);
				}
				if ("reportsTo" in b) patch.reportsTo = b.reportsTo === null ? null : str(b.reportsTo, "reportsTo", 60, true);
				if ("model" in b) patch.model = str(b.model, "model", 120);
				if ("paused" in b) { need(typeof b.paused === "boolean", "paused must be true or false"); patch.paused = b.paused; }
				if ("fallbackModel" in b) patch.fallbackModel = str(b.fallbackModel, "fallbackModel", 120);
				if ("capacity" in b) patch.capacity = int(b.capacity, "capacity", 1, 5);
				need(Object.keys(patch).length > 0, "nothing to change");
				// any edit by the user is also a retry: the runner skips staff whose last start failed until then
				store.append("staff.updated", { id, ...patch, runError: "" }, "user");
				return { staff: store.state.staff[id] };
			},
		},
		{ m: "DELETE", re: /^\/api\/staff\/([^/]+)$/, fn: ([id]) => { staffOr404(id); store.append("staff.left", { id }, "user"); return OK; } },
		{
			m: "PUT", re: /^\/api\/flows$/, fn: (_, b) => {
				object(b);
				need(Array.isArray(b.flows), "flows must be a list");
				const flows = b.flows.map((f) => {
					object(f);
					need(["handoff", "loop"].includes(f.kind), "kind must be handoff or loop");
					return { from: str(f.from, "from", 60, true), to: str(f.to, "to", 60, true), kind: f.kind, max: int(f.max ?? 3, "max", 0, 10) };
				});
				const before = store.state.flows;
				store.append("flows.saved", { flows }, "user");
				// SPEC §8.1: the Advisor sees the user's layout edit as an order and adapts
				const key = (f) => `${f.from}>${f.to}:${f.kind}:${f.max}`;
				const added = flows.filter((f) => !before.some((o) => key(o) === key(f))).map((f) => `${f.from} → ${f.to}${f.kind === "loop" ? ` (loop, max ${f.max})` : ""}`);
				const removed = before.filter((o) => !flows.some((f) => key(o) === key(f))).map((f) => `${f.from} → ${f.to}`);
				if (added.length || removed.length) {
					store.append("order.added", { id: store.nextId("O"), to: "Advisor", text: `The user changed the Team layout.${added.length ? ` Added: ${added.join(", ")}.` : ""}${removed.length ? ` Removed: ${removed.join(", ")}.` : ""} New tasks follow it; adjust staffing and open tasks to match.` }, "user");
				}
				return { flows };
			},
		},
		{
			m: "PUT", re: /^\/api\/goal$/, fn: (_, b) => {
				if (b === null) { store.append("goal.set", null, "user"); return OK; }
				object(b);
				const taskIds = strs(b.taskIds, "taskIds");
				taskIds.forEach((id) => need(Object.hasOwn(store.state.tasks, id) || Object.hasOwn(store.state.archived, id), `no such task ${id}`, 404));
				store.append("goal.set", { title: str(b.title, "title", 200, true), taskIds }, "user");
				return { goal: store.state.goal };
			},
		},
		// API keys: write-only. The value is never stored in Terrarium's files or sent back; GET only says set / not set.
		{
			m: "GET", re: /^\/api\/secrets$/, fn: (_, __, q) => ({
				set: Object.fromEntries(String(q.get("names") ?? "").split(",").filter((n) => KEY_ENV.test(n)).map((n) => [n, Boolean(env[n])])),
			}),
		},
		{
			m: "POST", re: /^\/api\/secrets$/, fn: async (_, b) => {
				object(b);
				const name = str(b.name, "name", 64, true);
				need(KEY_ENV.test(name), "the variable name must end in _KEY or _TOKEN, e.g. DEEPSEEK_API_KEY");
				need(typeof b.value === "string" && b.value.trim().length > 0 && b.value.length <= 4096 && !/[\r\n]/.test(b.value), "the key must be one non-empty line");
				let saved;
				try { saved = await onSetEnv(name, b.value.trim()); } catch (e) { need(false, e.message); }
				return { name, saved };
			},
		},
		{ m: "GET", re: /^\/api\/models\/status$/, fn: () => onModelStatus() },
		{
			m: "POST", re: /^\/api\/models\/([^/]+)\/selftest$/, fn: async ([name]) => {
				need(loadProfiles(profiles).some((p) => p.name === name), `no model profile ${name}`, 404);
				try { return await onSelfTest(name); } catch (e) { need(false, e.message); }
			},
		},
		{ m: "GET", re: /^\/api\/models$/, fn: () => ({ profiles: loadProfiles(profiles) }) },
		{
			m: "PUT", re: /^\/api\/models$/, fn: async (_, b) => {
				object(b);
				need(Array.isArray(b.profiles), "profiles must be a list");
				const names = new Set();
				for (const p of b.profiles) {
					object(p);
					str(p.name, "profile name", 60, true);
					need(!names.has(p.name), `two entries are named ${p.name}`);
					names.add(p.name);
					need(Array.isArray(p.settings ?? []), "settings must be a list");
					const err = validateProfile(p);
					need(!err, `${p.name}: ${err}`);
				}
				saveProfiles(profiles, b.profiles);
				await onModelsSaved();
				return { profiles: b.profiles };
			},
		},
		{
			m: "POST", re: /^\/api\/models\/([^/]+)\/(start|stop|restart)$/, fn: async ([name, action]) => {
				const prof = loadProfiles(profiles).find((p) => p.name === name);
				need(prof, `no model profile ${name}`, 404);
				need(kindOf(prof) === "local", "only local models have an engine to start or stop");
				try { await onModelAction(name, action); } catch (e) { need(false, e.message); }
				return OK;
			},
		},
	];

	async function dispatch(method, url, body) {
		let pathMatched = false;
		for (const r of routes) {
			const m = url.pathname.match(r.re);
			if (!m) continue;
			pathMatched = true;
			if (r.m !== method) continue;
			let params;
			try { params = m.slice(1).map(decodeURIComponent); } catch { need(false, "bad URL encoding"); }
			const out = await r.fn(params, body, url.searchParams);
			return Array.isArray(out) ? out : [r.status ?? 200, out];
		}
		need(!pathMatched, "not found", 404);
		need(false, "method not allowed", 405);
	}

	// Resolves with the parsed body, or undefined when the request had none.
	function readJson(req, max = MAX_BODY) {
		return new Promise((resolve, reject) => {
			const chunks = [];
			let size = 0;
			// Keep consuming after the cap so the client finishes its upload and can read the 413.
			req.on("data", (c) => {
				size += c.length;
				if (size > max) return reject(new HttpError(413, `body over ${Math.round(max / 1024)} KB`));
				chunks.push(c);
			});
			req.on("end", () => {
				if (size > max) return;
				if (!size) return resolve(undefined);
				try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
				catch { reject(new HttpError(400, "invalid JSON")); }
			});
			req.on("error", reject);
		});
	}

	const send = (res, status, payload) => {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
		res.end(JSON.stringify(payload));
	};

	const sameToken = (a, b) => {
		const x = Buffer.from(String(a)), y = Buffer.from(String(b));
		return x.length === y.length && timingSafeEqual(x, y);
	};
	// GitHub webhook (SPEC §7.4): signed with the office's webhook secret, so it needs none of the local
	// checks (GitHub calls from outside). An opened issue becomes a task, waiting for sign-off when the gate is on.
	const githubWebhook = async (req, res) => {
		if (!webhookSecret) return send(res, 404, { error: "webhook not configured" });
		if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); return res.end(); }
		const raw = await readRaw(req);
		const want = "sha256=" + createHmac("sha256", webhookSecret).update(raw).digest("hex");
		if (!sameToken(String(req.headers["x-hub-signature-256"] ?? ""), want)) return send(res, 401, { error: "bad signature" });
		const event = req.headers["x-github-event"];
		if (event === "ping") return send(res, 200, OK);
		let body;
		try { body = JSON.parse(raw.toString("utf8")); } catch { return send(res, 400, { error: "invalid JSON" }); }
		// an opened issue becomes work; an opened pull request becomes a review task (SPEC §7.4)
		const pr = event === "pull_request" && ["opened", "reopened", "ready_for_review"].includes(body.action) && body.pull_request;
		if (!(event === "issues" && body.action === "opened" && body.issue) && !pr) return send(res, 202, { ignored: `${event}/${body.action}` });
		const id = store.nextId("T");
		const issue = pr || body.issue;
		const kind = pr ? "pull request" : "issue";
		const reviewer = pr && Object.hasOwn(store.state.roles, "Reviewer") ? "Reviewer" : "";
		store.append("task.created", {
			id, title: `${pr ? "Review: " : ""}${String(issue.title ?? "GitHub " + kind)}`.slice(0, 200), description: String(issue.body ?? "").slice(0, 10000),
			attachments: [{ name: `${kind} #${issue.number}`, ref: String(issue.html_url ?? "") }],
			...(pr ? { role: reviewer || "Advisor", route: reviewer ? ["Reviewer", "Advisor"] : ["Advisor"], requirements: [{ text: "Review the changes and leave findings", done: false, evidence: "" }] } : {}),
			status: store.state.office.gate === "off" ? "ready" : "proposed", createdBy: "github",
		}, "github");
		if (store.state.tasks[id].status === "proposed") {
			store.append("inbox.added", { id: store.nextId("I"), kind: "signoff", taskId: id, from: "github", text: `Sign off ${id} from GitHub ${kind} #${issue.number}: ${issue.title}`, options: ["approve", "reject"], answer: null, createdAt: Date.now() }, "github");
		}
		return send(res, 201, { task: id });
	};
	function readRaw(req) {
		return new Promise((resolve, reject) => {
			const chunks = [];
			let size = 0;
			req.on("data", (c) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
			req.on("end", () => (size > MAX_BODY ? reject(new HttpError(413, "body over 256 KB")) : resolve(Buffer.concat(chunks))));
			req.on("error", reject);
		});
	}

	const handler = async (req, res) => {
		try {
			if (new URL(req.url, "http://x").pathname === "/webhook/github") return await githubWebhook(req, res);
			// Claude Code / Codex as model endpoints for DeepSeek Harness: loopback only, no browsers, the per-run key
			const cliMatch = /^\/cli\/(claude-code|codex)\/v1\/(models|chat\/completions)$/.exec(new URL(req.url, "http://x").pathname);
			if (cliMatch) {
				const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
				if (!cliKey || !bearer || !sameToken(bearer, cliKey)) return send(res, 401, { error: { message: "bad key" } });
				if (req.headers.origin) return send(res, 403, { error: { message: "not for web pages" } });
				if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(req.headers.host ?? ""))) return send(res, 403, { error: { message: "loopback only" } });
				const body = req.method === "POST" ? await readJson(req, 16 * 1024 * 1024) : {}; // a whole conversation with tools
				return await handleChat(req, res, { kind: cliMatch[1], body, models: await cliModels(cliMatch[1]) });
			}
			// Remote access (the phone app): a valid bearer token is the credential and replaces the
			// loopback-only, origin and x-terrarium checks. It only reaches /api/*.
			const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
			const remote = Boolean(remoteToken && bearer && sameToken(bearer, remoteToken));
			// SPEC §9: the local API needs the office's API token (api-token file) as well as loopback
			const local = Boolean(apiToken && bearer && sameToken(bearer, apiToken));
			if (bearer && !remote && !local) return send(res, 401, { error: "bad token" });
			if (apiToken && !remote && !local && new URL(req.url, "http://x").pathname.startsWith("/api/")) return send(res, 401, { error: "API token required (the api-token file in the office folder)" });
			if (remote) {
				const url = new URL(req.url, "http://x");
				if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
				if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
				const body = req.method === "GET" || req.method === "DELETE" ? undefined : await readJson(req);
				const [status, payload] = await dispatch(req.method, url, body);
				if (status === 204) { res.writeHead(204, { "cache-control": "no-store" }); return res.end(); }
				return send(res, status, payload);
			}
			const host = req.headers.host;
			if (host !== `127.0.0.1:${bound}` && host !== `localhost:${bound}`) return send(res, 403, { error: "loopback only" });
			const origin = req.headers.origin;
			if (origin && allowed.has(origin)) {
				res.setHeader("access-control-allow-origin", origin);
				res.setHeader("vary", "Origin");
			}
			res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
			res.setHeader("access-control-allow-headers", "content-type, x-terrarium, authorization");
			if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
			// Claude Code hooks (lib/hook.mjs) post here with their run's token: heartbeat + scope decisions.
			const hookMatch = /^\/hook\/([A-Za-z0-9_-]{16,})$/.exec(new URL(req.url, "http://x").pathname);
			if (hookMatch) {
				if (origin) return send(res, 403, { error: "hooks are for agent CLIs, not web pages" });
				if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); return res.end(); }
				const decision = onHook(hookMatch[1], await readJson(req), new URL(req.url, "http://x").searchParams.get("staff") || "");
				return decision ? send(res, 200, decision) : send(res, 404, { error: "unknown or expired token" });
			}
			// MCP for agent CLIs: the token in the path is the credential. Browsers are refused outright
			// (no page should talk MCP to this office), which also keeps CSRF out.
			const mcpMatch = /^\/mcp\/([A-Za-z0-9_-]{16,})$/.exec(new URL(req.url, "http://x").pathname);
			if (mcpMatch) {
				if (!mcp) return send(res, 404, { error: "MCP is not available" });
				if (origin) return send(res, 403, { error: "MCP is for agent CLIs, not web pages" });
				if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); return res.end(); }
				const [status, payload] = await mcp.handle(mcpMatch[1], await readJson(req));
				if (payload === null) { res.writeHead(status); return res.end(); }
				return send(res, status, payload);
			}
			if (req.method !== "GET" && req.headers["x-terrarium"] !== "1") return send(res, 403, { error: "x-terrarium: 1 header required" });
			const body = req.method === "GET" ? undefined : await readJson(req);
			const [status, payload] = await dispatch(req.method, new URL(req.url, "http://x"), body);
			if (status === 204) { res.writeHead(204, { "cache-control": "no-store" }); return res.end(); }
			send(res, status, payload);
		} catch (e) {
			if (e instanceof HttpError) return send(res, e.status, { error: e.message });
			console.warn(`terrarium api: ${e.stack ?? e}`);
			send(res, 500, { error: "internal error" });
		}
	};
	// One listener on loopback, plus one on the remote address when remote access is on.
	// "0.0.0.0" / "::" already include loopback, so then that is the only listener.
	const wildcard = remoteBind === "0.0.0.0" || remoteBind === "::";
	const servers = [createServer(handler)];
	if (remoteToken && remoteBind && !wildcard) servers.push(createServer(handler));
	// listen errors reach `ready`; later server errors have no caller to report to
	for (const s of servers) s.on("error", () => {});
	const listen = (s, p, h) => new Promise((resolve, reject) => {
		s.once("error", reject);
		s.listen(p, h, () => resolve(s.address().port));
		s.unref(); // the host process (dsh) stays up on its own; an office must never keep a process alive
	});
	const ready = (async () => {
		bound = await listen(servers[0], port, remoteToken && wildcard ? remoteBind : "127.0.0.1");
		if (servers[1]) await listen(servers[1], bound, remoteBind);
		return bound;
	})();

	/**
	 * One API call carried over dsh's own authenticated /api bridge (SPEC §8.2: no separate server).
	 * envelope = { method, path, body }; returns [status, payload]. dsh has already admitted the caller.
	 */
	const bridge = async (envelope) => {
		try {
			const method = String(envelope?.method ?? "GET").toUpperCase();
			const url = new URL(String(envelope?.path ?? ""), "http://x");
			if (!url.pathname.startsWith("/api/")) return [404, { error: "not found" }];
			const [status, payload] = await dispatch(method, url, method === "GET" ? undefined : envelope?.body);
			return [status, status === 204 ? null : payload];
		} catch (e) {
			if (e instanceof HttpError) return [e.status, { error: e.message }];
			console.warn(`terrarium api (bridge): ${e.stack ?? e}`);
			return [500, { error: "internal error" }];
		}
	};

	return {
		ready,
		bridge,
		get port() { return bound; },
		close() {
			return Promise.all(servers.map((s) => new Promise((resolve) => {
				if (!s.listening) return resolve();
				s.close(() => resolve());
				s.closeAllConnections();
			})));
		},
	};
}
