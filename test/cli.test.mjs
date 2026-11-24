import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBoard } from '../lib/import.js';

const BIN = new URL('../bin/terrarium.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const BOARD = `# Board

## Tasks
- [ ] T-007 Add login screen · scope: \`src/ui/login/**\`, \`src/ui/shared/**\` · role: Coder · after: T-003 · budget: 30m · done when: you can log in and out
- [ ] T-008 Write docs

## Queue
- [ ] T-009 Fix crash on exit · budget: 1h30m

## Requests
- [ ] R-1 Please add dark mode

## Orders
- STOP touching the shop

## Messages
- hello from the user

## Completed
- [x] T-003 Set up project · role: Builder
`;

test('parseBoard reads tasks, queue, completed and skips the rest', () => {
	const { tasks, skipped } = parseBoard(BOARD);
	assert.equal(skipped, 3);
	assert.equal(tasks.length, 4);
	assert.deepEqual(tasks[0], {
		title: 'Add login screen', scope: ['src/ui/login/**', 'src/ui/shared/**'], role: 'Coder', dependsOn: ['T-003'],
		budgetMin: 30, requirements: [{ text: 'you can log in and out' }], status: 'ready', sourceId: 'T-007',
	});
	assert.equal(tasks[1].title, 'Write docs');
	assert.equal(tasks[2].budgetMin, 90);
	assert.equal(tasks[2].status, 'ready');
	assert.equal(tasks[3].status, 'done');
	assert.equal(tasks[3].sourceId, 'T-003');
});

// A tiny fake host: records requests, answers like the real API.
async function fakeHost(t) {
	const st = { reqs: [], polls: 0, tasks: {}, goal: null };
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', (c) => (body += c));
		req.on('end', () => {
			const b = body ? JSON.parse(body) : undefined;
			st.reqs.push({ method: req.method, url: req.url, body: b, headers: req.headers });
			const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
			if (req.method === 'GET' && req.url === '/api/state') {
				st.polls++;
				for (const task of Object.values(st.tasks)) if (st.polls >= 2 && !st.ask) task.status = 'done';
				return send(200, {
					state: { office: { name: 'Lab', stopped: false }, goal: st.goal, staff: { 'S-1': { id: 'S-1', name: 'Ann', role: 'Coder', status: 'working' } },
						tasks: { ...st.tasks, 'T-9': { id: 'T-9', title: 'Busy', status: 'in_progress', assignee: 'S-1' } },
						inbox: { 'I-1': { id: 'I-1', kind: 'question', taskId: 'T-9', text: 'Which DB?', options: ['pg', 'sqlite'], answer: null },
						...(st.ask ? { 'I-2': { id: 'I-2', kind: 'question', taskId: 'T-1', text: 'Pick one', options: [], answer: null } } : {}) } },
					progress: { pct: 40 }, columns: { 'T-9': 'in_progress', ...Object.fromEntries(Object.keys(st.tasks).map((k) => [k, 'ready'])) },
				});
			}
			if (req.method === 'POST' && req.url === '/api/tasks') {
				const id = `T-${Object.keys(st.tasks).length + 1}`;
				st.tasks[id] = { ...b, id, status: 'ready' };
				return send(201, { task: st.tasks[id] });
			}
			if (req.method === 'PUT' && req.url === '/api/goal') { st.goal = b; return send(200, { goal: b }); }
			if (req.method === 'PATCH') return send(200, { task: b });
			if (req.url.startsWith('/api/inbox/')) return send(200, { ok: true });
			send(404, { error: 'nope' });
		});
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	t.after(() => server.close());
	st.url = `http://127.0.0.1:${server.address().port}`;
	return st;
}

const cli = (args, env = {}) => new Promise((resolve) =>
	execFile(process.execPath, [BIN, ...args], { env: { ...process.env, TERRARIUM_POLL_MS: '20', ...env } }, (err, stdout, stderr) =>
		resolve({ code: err ? err.code : 0, stdout, stderr })));

test('status prints office, columns, staff and inbox', async (t) => {
	const h = await fakeHost(t);
	const r = await cli(['status', '--url', h.url]);
	assert.equal(r.code, 0);
	assert.match(r.stdout, /Office: Lab/);
	assert.match(r.stdout, /in_progress 1/);
	assert.match(r.stdout, /Ann \(Coder\) working - T-9 Busy/);
	assert.match(r.stdout, /I-1 \[question\] Which DB\?/);
	const j = await cli(['status', '--json'], { TERRARIUM_URL: h.url });
	assert.equal(JSON.parse(j.stdout).goal, null);
});

test('task add sends the right body and the CSRF header', async (t) => {
	const h = await fakeHost(t);
	const r = await cli(['task', 'add', 'Do it', '--req', 'a', '--req', 'b', '--priority', '1', '--scope', 'x/**,y', '--url', h.url]);
	assert.equal(r.code, 0);
	const post = h.reqs.find((q) => q.method === 'POST');
	assert.equal(post.headers['x-terrarium'], '1');
	assert.deepEqual(post.body, { title: 'Do it', priority: 1, scope: ['x/**', 'y'], requirements: [{ text: 'a' }, { text: 'b' }] });
});

test('run --wait sets the goal, follows the task to done, exits 0', async (t) => {
	const h = await fakeHost(t);
	const r = await cli(['run', 'Ship it', '--wait', '--url', h.url, '--token', 'sekret']);
	assert.equal(r.code, 0, r.stderr);
	assert.deepEqual(h.goal, { title: 'Ship it', taskIds: ['T-1'] });
	assert.match(r.stdout, /T-1 done/);
	assert.equal(h.reqs[0].headers.authorization, 'Bearer sekret');
});

test('run --wait exits 2 when a question for the task is open', async (t) => {
	const h = await fakeHost(t);
	h.ask = true;
	const r = await cli(['run', 'Hard thing', '--wait', '--url', h.url]);
	assert.equal(r.code, 2);
	assert.match(r.stdout, /Waiting on you: I-2 Pick one/);
});

test('answer posts to the inbox route', async (t) => {
	const h = await fakeHost(t);
	const r = await cli(['answer', 'I-1', 'use', 'sqlite', '--url', h.url]);
	assert.equal(r.code, 0);
	const q = h.reqs.find((x) => x.url === '/api/inbox/I-1/answer');
	assert.deepEqual(q.body, { answer: 'use sqlite' });
});

test('import --dry-run creates nothing, import creates tasks with mapped deps', async (t) => {
	const h = await fakeHost(t);
	const file = join(mkdtempSync(join(tmpdir(), 'terr-')), 'Board.md');
	writeFileSync(file, BOARD);
	const dry = await cli(['import', file, '--dry-run', '--url', h.url]);
	assert.equal(dry.code, 0);
	assert.match(dry.stdout, /4 tasks, 3 skipped/);
	assert.equal(h.reqs.length, 0);
	const r = await cli(['import', file, '--url', h.url]);
	assert.equal(r.code, 0, r.stderr);
	assert.match(r.stdout, /Imported 4 tasks/);
	// T-003 (listed last) is created before T-007, so T-007's "after: T-003" maps to its new id.
	assert.deepEqual(h.reqs.find((q) => q.body?.title === 'Add login screen').body.dependsOn, ['T-3']);
});

test('host not running gives a clear error', async () => {
	const r = await cli(['status', '--url', 'http://127.0.0.1:1']);
	assert.equal(r.code, 1);
	assert.match(r.stderr, /Terrarium host not running at http:\/\/127\.0\.0\.1:1/);
});
