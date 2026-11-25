// Mock Terrarium office for developing the phone app without the real host.
// Same routes, auth and state shape the app uses (CONTRACTS.md §6, §9-§13). No dependencies.
//   node mobile/mock/server.mjs            -> http://0.0.0.0:47901, token "dev-token"
//   PORT=47902 TOKEN=abc BIND=127.0.0.1 node mobile/mock/server.mjs
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export function seed() {
	const now = Date.now();
	const t = (id, title, priority, status, assignee, reqs, extra = {}) => ({
		id, title, priority, status, assignee, role: "Coder", route: ["Coder", "Tester", "Advisor"], stage: 0,
		description: `${title}.`, summary: "", requirements: reqs.map(([text, done]) => ({ text, done, evidence: done ? "checked by hand" : "" })),
		progress: { done: "", left: "", tried: "" }, history: [{ ts: now - 60000, by: "user", text: "created" }],
		createdAt: now - 3600000, updatedAt: now - 60000, ...extra,
	});
	return {
		rev: 1,
		office: { name: "Lobby office", stopped: false, gate: "on", dailyBudgetUsd: 10 },
		goal: { title: "Lobby v1", taskIds: ["T-1", "T-2", "T-3", "T-4", "T-5"] },
		staff: {
			"S-1": { id: "S-1", name: "Advisor", role: "Advisor", model: "deepseek/deepseek-v4-pro", status: "idle", paused: false },
			"S-2": { id: "S-2", name: "Coder 1", role: "Coder", model: "deepseek/deepseek-v4", status: "working", paused: false },
			"S-3": { id: "S-3", name: "Tester 1", role: "Tester", model: "tr-qwen-27b/qwen", status: "working", paused: false },
			"S-4": { id: "S-4", name: "Builder 1", role: "Builder", model: "", status: "waiting", paused: true, runError: "no model set" },
		},
		tasks: {
			"T-1": t("T-1", "Net retries drop players on rejoin", 0, "in_progress", "S-2", [["Reconnect keeps the slot", true], ["No duplicate player", true], ["Inventory intact", false], ["Net tests pass", false]],
				{ summary: "Inventory reload races the join event", progress: { done: "slot kept", left: "inventory reload races the join event", tried: "" } }),
			"T-2": t("T-2", "Shop buy button does nothing", 1, "ready", null, [["Buying adds the item", false], ["Not enough coins shows the toast", false]]),
			"T-3": t("T-3", "Spawn points on lobby map", 1, "in_progress", "S-3", [["4 spawns", true], ["No overlap", true], ["Tests pass", false]], { stage: 1 }),
			"T-4": t("T-4", "Forest asset pack", 1, "needs_user", "S-4", [["Trees placed", false]], { role: "Builder" }),
			"T-5": t("T-5", "Lobby map blockout", 2, "done", null, [["Walls", true], ["Floor", true]], { stage: 3 }),
			"T-6": t("T-6", "Ambient sound loop", 2, "proposed", null, [["Loops without a click", false]]),
		},
		inbox: {
			"I-1": { id: "I-1", kind: "question", taskId: "T-4", from: "S-4", text: "Buy the $15 forest asset pack, or model the trees (~3 h)?", options: ["Buy", "Model them"], answer: null, createdAt: now - 120000 },
			"I-2": { id: "I-2", kind: "signoff", taskId: "T-6", from: "S-1", text: "Sign off T-6: Ambient sound loop", options: ["approve", "reject"], answer: null, createdAt: now - 90000 },
			"I-3": { id: "I-3", kind: "budget", taskId: "T-1", from: "system", text: "T-1 Net retries used its 45 min budget, 2/4 left", options: ["+30 min", "Split", "Stop"], answer: null, createdAt: now - 30000 },
		},
		notes: [], seq: { T: 6, I: 3, N: 0, S: 4 }, corruptLines: 0, archived: {},
	};
}

const COLUMN = (t) => {
	if (t.status === "blocked" || t.status === "needs_user") return "blocked";
	if (t.status === "failed") return "ready";
	const role = t.route?.[t.stage];
	if (["ready", "in_progress"].includes(t.status) && role === "Tester") return "testing";
	if (["ready", "in_progress"].includes(t.status) && (role === "Advisor" || role === "Reviewer")) return "review";
	return t.status;
};

export function startMock({ port = 47901, bind = "0.0.0.0", token = "dev-token", tickMs = 5000 } = {}) {
	const s = seed();
	const bump = () => { s.rev += 1; };
	const progress = () => {
		const ids = s.goal?.taskIds ?? [];
		let w = 0, got = 0;
		for (const id of ids) {
			const t = s.tasks[id]; if (!t) continue;
			const n = Math.max(1, t.requirements.length);
			w += n; got += t.status === "done" ? n : t.requirements.filter((r) => r.done).length;
		}
		return { pct: w ? Math.round((got / w) * 100) : 0, done: ids.filter((id) => s.tasks[id]?.status === "done").length, inProgress: 0, blocked: 0, notStarted: 0, total: ids.length };
	};
	const snapshot = () => ({ state: s, progress: s.goal ? progress() : null, columns: Object.fromEntries(Object.values(s.tasks).map((t) => [t.id, COLUMN(t)])) });

	// Something to watch: the coder ticks a requirement now and then.
	const timer = tickMs ? setInterval(() => {
		const t = s.tasks["T-1"];
		const r = t.requirements.find((x) => !x.done);
		if (s.office.stopped || !r) return;
		r.done = true; t.updatedAt = Date.now();
		t.history.push({ ts: Date.now(), by: "S-2", text: `checked: ${r.text}` });
		bump();
	}, tickMs) : null;

	const send = (res, status, body) => {
		if (body === undefined) { res.writeHead(status); return res.end(); }
		res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify(body));
	};
	const readJson = (req) => new Promise((resolve) => {
		let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { try { resolve(b ? JSON.parse(b) : undefined); } catch { resolve(null); } });
	});

	const server = createServer(async (req, res) => {
		const url = new URL(req.url, "http://x");
		const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
		if (bearer !== token) return send(res, 401, { error: bearer ? "bad remote token" : "remote token required" });
		const p = url.pathname, m = req.method;
		let r;
		if (m === "GET" && p === "/api/state") return url.searchParams.get("rev") === String(s.rev) ? send(res, 204) : send(res, 200, snapshot());
		if (m === "GET" && (r = p.match(/^\/api\/tasks\/([^/]+)\/long$/))) {
			const t = s.tasks[decodeURIComponent(r[1])];
			if (!t) return send(res, 404, { error: "no such task" });
			const full = `# ${t.id} ${t.title}\n\n${t.description}\n\n` + Array.from({ length: 40 }, (_, i) => `## claimed ${i}\nWorked on it, step ${i}.\n`).join("\n");
			const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0), limit = 800;
			return send(res, 200, { text: full.slice(offset, offset + limit), offset, total: full.length, more: offset + limit < full.length });
		}
		const body = await readJson(req);
		if (m === "POST" && p === "/api/stop") { s.office.stopped = true; bump(); return send(res, 200, { ok: true }); }
		if (m === "POST" && p === "/api/resume") { s.office.stopped = false; bump(); return send(res, 200, { ok: true }); }
		if (m === "POST" && (r = p.match(/^\/api\/inbox\/([^/]+)\/answer$/))) {
			const item = s.inbox[decodeURIComponent(r[1])];
			if (!item) return send(res, 404, { error: "no such inbox item" });
			if (typeof body?.answer !== "string" || !body.answer.trim()) return send(res, 400, { error: "answer is required" });
			item.answer = body.answer.trim();
			const t = s.tasks[item.taskId];
			if (t && item.kind === "signoff") t.status = item.answer === "approve" ? "ready" : "cancelled";
			else if (t && t.status === "needs_user") t.status = "ready";
			bump(); return send(res, 200, { item });
		}
		if (m === "PATCH" && (r = p.match(/^\/api\/staff\/([^/]+)$/))) {
			const st = s.staff[decodeURIComponent(r[1])];
			if (!st) return send(res, 404, { error: "no such staff member" });
			if (typeof body?.paused !== "boolean") return send(res, 400, { error: "paused must be true or false" });
			st.paused = body.paused; bump(); return send(res, 200, { staff: st });
		}
		send(res, 404, { error: "not found" });
	});
	const ready = new Promise((resolve) => server.listen(port, bind, () => resolve(server.address().port)));
	return { ready, close: () => { if (timer) clearInterval(timer); server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { PORT = "47901", BIND = "0.0.0.0", TOKEN = "dev-token" } = process.env;
	const mock = startMock({ port: Number(PORT), bind: BIND, token: TOKEN });
	mock.ready.then((port) => console.log(`mock Terrarium on http://${BIND}:${port}  token: ${TOKEN}`));
}
