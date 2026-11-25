import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { openStore } from "../lib/store.js";
import { createApi } from "../lib/api.js";

let dir, store, api, port;

before(async () => {
	dir = mkdtempSync(join(tmpdir(), "terrarium-api-"));
	store = openStore(join(dir, "office.jsonl"));
	api = createApi({ store, profiles: join(dir, "models.json"), port: 0 });
	await api.ready;
	port = api.port;
});

after(async () => {
	await api.close();
	rmSync(dir, { recursive: true, force: true });
});

// node:http rather than fetch: fetch will not let us set a Host header.
function call(method, path, { body, headers = {}, host = `127.0.0.1:${port}` } = {}) {
	const data = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = request({
			host: "127.0.0.1", port, method, path,
			headers: { host, ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}), ...headers },
		}, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (c) => { text += c; });
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text, json: text ? JSON.parse(text) : null }));
		});
		req.on("error", reject);
		if (data) req.write(data);
		req.end();
	});
}
const write = (method, path, body) => call(method, path, { body, headers: { "x-terrarium": "1" } });

test("GET /api/state returns state, progress and columns", async () => {
	const r = await call("GET", "/api/state");
	assert.equal(r.status, 200);
	assert.equal(r.json.state.office.stopped, false);
	assert.equal(r.json.progress, null);
	assert.deepEqual(r.json.columns, {});
});

test("POST without x-terrarium is refused", async () => {
	const r = await call("POST", "/api/stop");
	assert.equal(r.status, 403);
	assert.equal(store.state.office.stopped, false);
});

test("wrong Host header is refused", async () => {
	const r = await call("GET", "/api/state", { host: "evil.example:" + port });
	assert.equal(r.status, 403);
});

test("POST /api/tasks creates a ready task", async () => {
	const r = await write("POST", "/api/tasks", { title: "Fix shop button", priority: 1 });
	assert.equal(r.status, 201);
	const task = store.state.tasks[r.json.task.id];
	assert.equal(task.status, "ready");
	assert.equal(task.priority, 1);
});

test("a dependency cycle is a 400", async () => {
	const a = (await write("POST", "/api/tasks", { title: "A" })).json.task.id;
	const b = (await write("POST", "/api/tasks", { title: "B", dependsOn: [a] })).json.task.id;
	const r = await write("PATCH", `/api/tasks/${a}`, { dependsOn: [b] });
	assert.equal(r.status, 400);
	assert.match(r.json.error, /cycle/);
});

test("PATCH changes priority", async () => {
	const id = Object.keys(store.state.tasks)[0];
	const r = await write("PATCH", `/api/tasks/${id}`, { priority: 0 });
	assert.equal(r.status, 200);
	assert.equal(store.state.tasks[id].priority, 0);
	assert.equal((await write("PATCH", `/api/tasks/${id}`, { priority: 9 })).status, 400);
});

test("stop and resume", async () => {
	assert.equal((await write("POST", "/api/stop")).status, 200);
	assert.equal(store.state.office.stopped, true);
	assert.equal((await write("POST", "/api/resume")).status, 200);
	assert.equal(store.state.office.stopped, false);
});

test("inbox answer is stored", async () => {
	const id = store.nextId("I");
	store.append("inbox.added", { id, kind: "question", taskId: null, from: "system", text: "Retry?", options: ["yes", "no"], answer: null }, "system");
	const r = await write("POST", `/api/inbox/${id}/answer`, { answer: "yes" });
	assert.equal(r.status, 200);
	assert.equal(store.state.inbox[id].answer, "yes");
	assert.equal((await write("POST", "/api/inbox/I-999/answer", { answer: "x" })).status, 404);
});

test("CORS preflight echoes only the app origin (and configured extras), not other local pages", async () => {
	const local = await call("OPTIONS", "/api/tasks", { headers: { origin: "http://localhost:5173" } });
	assert.equal(local.headers["access-control-allow-origin"], undefined, "a random local dev server page is refused");
	const ok = await call("OPTIONS", "/api/tasks", { headers: { origin: "dsh-app://app" } });
	assert.equal(ok.status, 204);
	assert.equal(ok.headers["access-control-allow-origin"], "dsh-app://app");
	const bad = await call("OPTIONS", "/api/tasks", { headers: { origin: "https://evil.test" } });
	assert.equal(bad.headers["access-control-allow-origin"], undefined);
});

test("bodies over 256 KB are a 413", async () => {
	const r = await write("POST", "/api/tasks", { title: "x".repeat(300 * 1024) });
	assert.equal(r.status, 413);
});

test("GET /api/state?rev=<current> answers 204 with no body; a change sends the new state", async () => {
	const first = await call("GET", "/api/state");
	const rev = first.json.state.rev;
	const same = await call("GET", `/api/state?rev=${rev}`);
	assert.equal(same.status, 204);
	assert.equal(same.text, "");
	await write("POST", "/api/stop");
	const changed = await call("GET", `/api/state?rev=${rev}`);
	assert.equal(changed.status, 200);
	assert.ok(changed.json.state.rev > rev);
	await write("POST", "/api/resume");
});

test("GET /api/tasks/:id/long is 404 for unknown tasks and empty without a docs store", async () => {
	assert.equal((await call("GET", "/api/tasks/T-999/long")).status, 404);
	const created = await write("POST", "/api/tasks", { title: "long doc target" });
	const r = await call("GET", `/api/tasks/${created.json.task.id}/long`);
	assert.equal(r.status, 200);
	assert.equal(r.json.text, "");
});

test("CORS allows the desktop app's dsh-app://app origin and still refuses other sites", async () => {
	const app = await call("GET", "/api/state", { headers: { origin: "dsh-app://app" } });
	assert.equal(app.headers["access-control-allow-origin"], "dsh-app://app");
	for (const origin of ["https://evil.example", "dsh-app://app.evil", "http://127.0.0.1.evil.example"]) {
		const r = await call("GET", "/api/state", { headers: { origin } });
		assert.equal(r.headers["access-control-allow-origin"], undefined, origin);
	}
});

test("PUT /api/models stores api and local entries, refuses secrets and duplicate names; only local models start", async () => {
	const profiles = [
		{ kind: "api", name: "deepseek", provider: "deepseek", model: "deepseek-v4-pro", apiKeyEnv: "DEEPSEEK_API_KEY" },
		{ kind: "local", name: "claude", engine: "llama.cpp", settings: [] },
	];
	assert.equal((await write("PUT", "/api/models", { profiles })).status, 200);
	assert.deepEqual((await call("GET", "/api/models")).json.profiles.map((p) => p.name), ["deepseek", "claude"]);
	assert.equal((await write("PUT", "/api/models", { profiles: [{ ...profiles[0], apiKey: "sk-1" }] })).status, 400);
	assert.equal((await write("PUT", "/api/models", { profiles: [profiles[0], profiles[0]] })).status, 400);
	assert.equal((await write("POST", "/api/models/deepseek/start")).status, 400);
	assert.equal((await write("PUT", "/api/models", { profiles: [profiles[1]] })).status, 200, "deleting = saving the list without it");
	assert.deepEqual((await call("GET", "/api/models")).json.profiles.map((p) => p.name), ["claude"]);
});

test("tasks keep assignee and route on create; the user can pass or send back a stage; gate is settable", async () => {
	for (const name of ["Coder", "Tester", "Advisor"]) store.append("role.saved", { name, description: "" }, "user");
	const hired = await write("POST", "/api/staff", { name: "Coder Z", role: "Coder" });
	const made = await write("POST", "/api/tasks", { title: "routed", assignee: hired.json.staff.id, route: ["Coder", "Advisor"] });
	assert.equal(made.json.task.assignee, hired.json.staff.id);
	assert.deepEqual(made.json.task.route, ["Coder", "Advisor"]);
	assert.equal((await write("POST", "/api/tasks", { title: "x", assignee: "S-nobody" })).status, 400);
	const id = made.json.task.id;
	assert.equal((await write("POST", `/api/tasks/${id}/handoff`, { result: "done" })).json.task.stage, 1);
	assert.equal((await write("POST", `/api/tasks/${id}/handoff`, { result: "passed", note: "looks right" })).json.task.status, "done");
	assert.equal((await write("POST", `/api/tasks/${id}/handoff`, { result: "done" })).status, 400, "nothing to pass on a done task");
	assert.equal((await write("PATCH", "/api/office", { gate: "off" })).json.office.gate, "off");
	assert.equal((await write("PATCH", "/api/office", { gate: "maybe" })).status, 400);
	assert.equal((await call("GET", "/api/tasks/%E0%A4%A/long")).status, 400, "bad URL encoding is a 400, not a 500");
});

test("POST /api/secrets hands the key to onSetEnv and never echoes it; GET only says set or not", async () => {
	const saved = {};
	const env = {};
	const local = createApi({ store, profiles: join(dir, "m2.json"), port: 0, env,
		onSetEnv: async (name, value) => { saved[name] = value; env[name] = value; return "user"; } });
	await local.ready;
	const req = (method, path, body) => new Promise((resolve, reject) => {
		const data = body ? JSON.stringify(body) : undefined;
		const r = request({ host: "127.0.0.1", port: local.port, method, path,
			headers: { host: `127.0.0.1:${local.port}`, "x-terrarium": "1", ...(data ? { "content-type": "application/json" } : {}) } }, (res) => {
			let text = ""; res.on("data", (c) => { text += c; }); res.on("end", () => resolve({ status: res.statusCode, text }));
		});
		r.on("error", reject); if (data) r.write(data); r.end();
	});
	try {
		assert.equal(JSON.parse((await req("GET", "/api/secrets?names=DEEPSEEK_API_KEY")).text).set.DEEPSEEK_API_KEY, false);
		const ok = await req("POST", "/api/secrets", { name: "DEEPSEEK_API_KEY", value: "  sk-secret-123  " });
		assert.equal(ok.status, 200);
		assert.ok(!ok.text.includes("sk-secret-123"), "the key is never sent back");
		assert.equal(saved.DEEPSEEK_API_KEY, "sk-secret-123");
		assert.equal(JSON.parse((await req("GET", "/api/secrets?names=DEEPSEEK_API_KEY,PATH")).text).set.DEEPSEEK_API_KEY, true);
		assert.ok(!("PATH" in JSON.parse((await req("GET", "/api/secrets?names=PATH")).text).set), "non-key names are not even reported");
		assert.equal((await req("POST", "/api/secrets", { name: "PATH", value: "C:\evil" })).status, 400, "cannot overwrite PATH");
		assert.equal((await req("POST", "/api/secrets", { name: "X_KEY", value: "a\nb" })).status, 400, "one line only");
		assert.ok(!readFileSync(join(dir, "m2.json"), { encoding: "utf8", flag: "a+" }).includes("sk-secret"), "not in the models file");
	} finally { await local.close(); }
});

test("remote access: a bearer token works from any host, a wrong one is 401, and it only reaches /api/*", async () => {
	const remote = createApi({ store, profiles: join(dir, "m3.json"), port: 0, remoteToken: "r".repeat(43), remoteBind: "" });
	await remote.ready;
	const req = (method, path, headers, body) => new Promise((resolve, reject) => {
		const data = body ? JSON.stringify(body) : undefined;
		const r = request({ host: "127.0.0.1", port: remote.port, method, path, headers: { host: `100.101.102.103:${remote.port}`, ...(data ? { "content-type": "application/json" } : {}), ...headers } }, (res) => {
			let text = ""; res.on("data", (c) => { text += c; }); res.on("end", () => resolve({ status: res.statusCode, text }));
		});
		r.on("error", reject); if (data) r.write(data); r.end();
	});
	try {
		assert.equal((await req("GET", "/api/state", {})).status, 403, "no token: loopback-only rules as before");
		assert.equal((await req("GET", "/api/state", { authorization: "Bearer wrong" })).status, 401);
		const ok = await req("GET", "/api/state", { authorization: `Bearer ${"r".repeat(43)}` });
		assert.equal(ok.status, 200);
		assert.ok(JSON.parse(ok.text).state);
		assert.equal((await req("POST", "/api/stop", { authorization: `Bearer ${"r".repeat(43)}` }, {})).status, 200, "writes need no x-terrarium header with the token");
		assert.equal(store.state.office.stopped, true);
		await req("POST", "/api/resume", { authorization: `Bearer ${"r".repeat(43)}` }, {});
		assert.equal((await req("POST", "/mcp/abcdefghijklmnopqrstuvwxyz", { authorization: `Bearer ${"r".repeat(43)}` }, {})).status, 404, "remote access is /api only");
	} finally { await remote.close(); }
});

test('PATCH /api/office layout: whiteboard positions merge in, null removes one, junk is refused', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openStore } = await import('../lib/store.js')
  const { createApi } = await import('../lib/api.js')
  const dir = mkdtempSync(join(tmpdir(), 'tr-layout-'))
  const store = openStore(join(dir, 'o.jsonl'))
  const api = createApi({ store, profiles: join(dir, 'm.json'), port: 0 })
  await api.ready
  t.after(async () => { await api.close(); rmSync(dir, { recursive: true, force: true }) })
  const patch = (body) => fetch(`http://127.0.0.1:${api.port}/api/office`, { method: 'PATCH', headers: { 'x-terrarium': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal((await patch({ layout: { 'S-1': { x: 10.4, y: 20 }, 'S-2': { x: 300, y: 40 } } })).status, 200)
  assert.equal((await patch({ layout: { 'S-2': null, 'S-3': { x: -5, y: 7 } } })).status, 200)
  assert.deepEqual(store.state.office.layout, { 'S-1': { x: 10, y: 20 }, 'S-3': { x: -5, y: 7 } })
  assert.equal((await patch({ layout: { 'S-1': { x: 'a', y: 1 } } })).status, 400)
})
