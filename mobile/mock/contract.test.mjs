// The phone app's requests, run against the mock and against the real lib/api.js.
// Keeps the mock honest and checks every field the Swift decoder requires (Terrarium/Models.swift).
//   node --test mobile/mock/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMock } from "./server.mjs";

const TOKEN = "test-token-123";

// Same required (non-optional) fields as the Swift Decodable structs.
function assertDecodable(snap) {
	const isStr = (v) => typeof v === "string", isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
	assert.ok(isObj(snap.state) && isObj(snap.columns), "state + columns");
	const s = snap.state;
	assert.equal(typeof s.rev, "number", "state.rev");
	assert.ok(isObj(s.office) && isObj(s.staff) && isObj(s.tasks) && isObj(s.inbox));
	if (snap.progress !== null && snap.progress !== undefined) assert.equal(typeof snap.progress.pct, "number");
	for (const st of Object.values(s.staff)) assert.ok(isStr(st.id) && isStr(st.name), "staff id/name");
	for (const t of Object.values(s.tasks)) {
		assert.ok(isStr(t.id) && isStr(t.title), "task id/title");
		for (const r of t.requirements ?? []) assert.ok(isStr(r.text), "requirement text");
		if (t.progress != null) assert.ok(isObj(t.progress));
	}
	for (const i of Object.values(s.inbox)) {
		assert.ok(isStr(i.id), "inbox id");
		assert.ok(i.answer === null || i.answer === undefined || isStr(i.answer), "inbox answer");
		assert.ok(i.options === undefined || (Array.isArray(i.options) && i.options.every(isStr)), "inbox options");
		assert.ok(i.from === undefined || i.from === null || isStr(i.from), "inbox from");
	}
	for (const v of Object.values(snap.columns)) assert.ok(isStr(v));
}

async function runAppFlow(base, { taskId, inboxId, staffId }) {
	const call = async (method, path, body, token = TOKEN) => {
		const res = await fetch(base + path, {
			method,
			headers: { authorization: `Bearer ${token}`, "x-terrarium": "1", ...(body ? { "content-type": "application/json" } : {}) },
			body: body ? JSON.stringify(body) : undefined,
		});
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : null };
	};
	assert.equal((await call("GET", "/api/state", null, "wrong")).status, 401, "wrong token is 401");

	const first = await call("GET", "/api/state");
	assert.equal(first.status, 200);
	assertDecodable(first.json);
	const rev = first.json.state.rev;
	assert.equal((await call("GET", `/api/state?rev=${rev}`)).status, 204, "unchanged rev is 204");

	assert.equal((await call("POST", "/api/stop")).status, 200);
	const stopped = await call("GET", `/api/state?rev=${rev}`);
	assert.equal(stopped.status, 200);
	assert.equal(stopped.json.state.office.stopped, true);
	assert.equal((await call("POST", "/api/resume")).status, 200);

	const ans = await call("POST", `/api/inbox/${inboxId}/answer`, { answer: "Buy" });
	assert.equal(ans.status, 200);
	assert.equal(ans.json.item.answer, "Buy");

	assert.equal((await call("PATCH", `/api/staff/${staffId}`, { paused: true })).status, 200);
	const after = await call("GET", "/api/state");
	assert.equal(after.json.state.staff[staffId].paused, true);
	assertDecodable(after.json);

	const long = await call("GET", `/api/tasks/${encodeURIComponent(taskId)}/long?offset=0`);
	assert.equal(long.status, 200);
	assert.equal(typeof long.json.text, "string");
	assert.equal(typeof long.json.offset, "number");
	assert.equal(typeof long.json.total, "number");
	assert.equal(typeof long.json.more, "boolean");
}

test("mock office answers the app's requests", async () => {
	const mock = startMock({ port: 0, bind: "127.0.0.1", token: TOKEN, tickMs: 0 });
	const port = await mock.ready;
	try { await runAppFlow(`http://127.0.0.1:${port}`, { taskId: "T-1", inboxId: "I-1", staffId: "S-2" }); }
	finally { await mock.close(); }
});

test("real lib/api.js answers the app's requests", async (t) => {
	let createApi, openStore, openDocs;
	try {
		({ createApi } = await import("../../lib/api.js"));
		({ openStore } = await import("../../lib/store.js"));
		({ openDocs } = await import("../../lib/docs.js"));
	} catch (e) { return t.skip(`lib/ not importable: ${e.message}`); }
	const dir = mkdtempSync(join(tmpdir(), "terrarium-mobile-"));
	const store = openStore(join(dir, "office.jsonl"));
	store.append("role.saved", { name: "Coder", description: "codes", canTake: ["build"], permission: "workspace-write", model: "", reportsTo: "Advisor" }, "system");
	const S = store.nextId("S");
	store.append("staff.hired", { id: S, name: "Coder 1", role: "Coder", engine: "", model: "" }, "user");
	const T = store.nextId("T");
	store.append("task.created", { id: T, title: "Shop button", priority: 1, requirements: [{ text: "works", done: false, evidence: "" }], status: "ready", createdBy: "user" }, "user");
	const I = store.nextId("I");
	store.append("inbox.added", { id: I, kind: "question", taskId: T, from: S, text: "Buy?", options: ["Buy", "Model them"], answer: null, createdAt: Date.now() }, S);
	const api = createApi({ store, profiles: join(dir, "models.json"), docs: openDocs(join(dir, "docs")), port: 0, remoteToken: TOKEN });
	const port = await api.ready;
	try { await runAppFlow(`http://127.0.0.1:${port}`, { taskId: T, inboxId: I, staffId: S }); }
	finally { await api.close(); rmSync(dir, { recursive: true, force: true }); }
});
