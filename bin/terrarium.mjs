#!/usr/bin/env node
// Terrarium CLI: talks to a running Terrarium host over its loopback HTTP API.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseBoard } from '../lib/import.js';
import { localToken } from '../lib/sdk.js';

const HELP = `terrarium [--url URL] [--token TOKEN] <command>

  status [--json]                      office, goal, columns, staff, open inbox items
  run "<goal>" [--role R] [--priority N] [--wait] [--json]
                                       with an Advisor: a team run (the Advisor plans it, the run follows the
                                       goal bar and prints a report). Without one (or with --role): one task;
                                       --wait follows it. Exit 0 done, 2 waiting on you, 1 error
  task add "<title>" [--req "..."]... [--priority N] [--role R] [--scope a,b]
  inbox                                list open inbox items
  answer <I-n> "<answer>"
  stop | resume
  import <Board.md> [--dry-run]        import a Planetarium 1.x board

URL defaults to http://127.0.0.1:47900 (env TERRARIUM_URL); token env TERRARIUM_TOKEN (remote use).`;

const BOOL = new Set(['json', 'wait', 'dry-run', 'help']);
const REPEAT = new Set(['req']);

export function parseArgs(argv) {
	const pos = [], opt = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith('--')) { pos.push(a); continue; }
		const [k, inline] = a.slice(2).split(/=(.*)/s);
		let v = true;
		if (!BOOL.has(k)) {
			v = inline ?? argv[++i];
			if (v === undefined) throw new Error(`--${k} needs a value`);
		}
		if (REPEAT.has(k)) (opt[k] ??= []).push(v); else opt[k] = v;
	}
	return { pos, opt };
}

class Fail extends Error { constructor(msg, code = 1) { super(msg); this.code = code; } }

export async function main(argv, env = process.env, out = (s) => console.log(s)) {
	let parsed;
	try { parsed = parseArgs(argv); } catch (e) { console.error(`terrarium: ${e.message}`); return 1; }
	const { pos, opt } = parsed;
	const [cmd, ...rest] = pos;
	if (!cmd || opt.help || cmd === 'help') { out(HELP); return 0; }
	const base = String(opt.url ?? env.TERRARIUM_URL ?? 'http://127.0.0.1:47900').replace(/\/+$/, '');
	// the local token is sent only to this machine; a remote office needs --token
	const token = opt.token ?? env.TERRARIUM_TOKEN ?? ((/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(base) && localToken(env)) || undefined);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const pollMs = Number(env.TERRARIUM_POLL_MS) || 2000;

	async function api(method, path, body) {
		const headers = { 'x-terrarium': '1' };
		if (token) headers.authorization = `Bearer ${token}`;
		if (body !== undefined) headers['content-type'] = 'application/json';
		let res;
		try {
			res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
		} catch {
			throw new Fail(`Terrarium host not running at ${base}`);
		}
		const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
		if (!res.ok) throw new Fail(data.error ?? `HTTP ${res.status} from ${path}`);
		return data;
	}
	const need = (v, what) => { if (v === undefined || v === '') throw new Fail(`missing ${what}\n\n${HELP}`); return v; };
	const prio = () => {
		if (opt.priority === undefined) return {};
		const n = Number(opt.priority);
		if (!Number.isInteger(n) || n < 0 || n > 3) throw new Fail('--priority must be 0-3');
		return { priority: n };
	};
	const taskBody = (title, extra = {}) => ({
		title, ...prio(), ...(opt.role ? { role: opt.role } : {}),
		...(opt.scope ? { scope: String(opt.scope).split(',').map((s) => s.trim()).filter(Boolean) } : {}), ...extra,
	});
	const openInbox = (state) => Object.values(state.inbox ?? {}).filter((i) => i.answer == null);
	const say = (data, text) => out(opt.json ? JSON.stringify(data, null, 2) : text);
	// the final report of a run: each task's result, spend, the latest stand-up, what waits on you
	const report = (s, ids) => {
		const tasks = ids.map((id) => s.tasks[id] ?? s.archived?.[id]).filter(Boolean)
			.map((t) => ({ id: t.id, title: t.title, status: t.status, summary: t.summary ?? '', spentMin: t.spentMin ?? 0, spentUsd: t.spentUsd ?? 0 }));
		return {
			goal: s.goal?.title ?? null, tasks,
			spentUsd: Math.round(tasks.reduce((a, t) => a + t.spentUsd, 0) * 100) / 100,
			standup: s.standups?.at(-1)?.text ?? null,
			waiting: openInbox(s).map((i) => ({ id: i.id, taskId: i.taskId, text: i.text, options: i.options ?? [] })),
		};
	};
	const reportText = (r) => [
		`Report${r.goal ? `: ${r.goal}` : ''}`,
		...r.tasks.map((t) => `  ${t.id} ${t.status.padEnd(11)} ${t.title}${t.summary ? ` - ${t.summary}` : ''}`),
		`Spend: $${r.spentUsd.toFixed(2)}`,
		...(r.standup ? [`Last stand-up: ${r.standup}`] : []),
		...r.waiting.map((i) => `Waiting on you: ${i.id} ${i.text}\n  terrarium answer ${i.id} "<answer>"`),
	].join('\n');
	async function teamRun(goal) {
		const before = new Set(Object.keys((await api('GET', '/api/state')).state.tasks));
		await api('POST', '/api/messages', { to: 'Advisor', text: `Headless run from the CLI. Goal: ${goal}\nPlan it into tasks with requirements, put up the goal bar for them (terrarium_set_goal), and get the office working. The run ends when the goal's tasks are done.` });
		if (!opt.json) out(`Sent the goal to the Advisor: ${goal}`);
		let last = '';
		const started = Date.now();
		for (;;) {
			await sleep(pollMs);
			const s = (await api('GET', '/api/state')).state;
			// the goal's tasks: the bar the Advisor put up, else every task created since the run started
			const ids = s.goal?.taskIds?.length ? s.goal.taskIds : Object.keys(s.tasks).filter((id) => !before.has(id));
			if (!ids.length) {
				if (Date.now() - started > 10 * 60_000) throw new Fail('the Advisor made no tasks in 10 minutes');
				continue;
			}
			const all = ids.map((id) => s.tasks[id] ?? s.archived?.[id]).filter(Boolean);
			const line = all.map((t) => `${t.id}:${t.status}`).join(' ');
			if (line !== last && !opt.json) out(line);
			last = line;
			const r = report(s, ids);
			if (all.length && all.every((t) => t.status === 'done' || t.status === 'cancelled')) {
				out(opt.json ? JSON.stringify({ report: r }) : reportText(r));
				return all.some((t) => t.status === 'done') ? 0 : 1;
			}
			// nothing moving and something waits on you: stop with the report (exit 2)
			const moving = all.some((t) => t.status === 'in_progress' || t.status === 'ready');
			if (!moving && r.waiting.length) { out(opt.json ? JSON.stringify({ report: r }) : reportText(r)); return 2; }
		}
	}

	try {
		switch (cmd) {
			case 'status': {
				const { state, progress, columns } = await api('GET', '/api/state');
				const counts = {};
				for (const c of Object.values(columns ?? {})) counts[c] = (counts[c] ?? 0) + 1;
				const staff = Object.values(state.staff ?? {}).map((s) => {
					const t = Object.values(state.tasks).find((x) => x.assignee === s.id && x.status === 'in_progress');
					return { id: s.id, name: s.name, role: s.role, status: s.status, task: t ? { id: t.id, title: t.title } : null };
				});
				const inbox = openInbox(state).map((i) => ({ id: i.id, kind: i.kind, taskId: i.taskId, text: i.text }));
				const data = { office: state.office?.name ?? '', stopped: !!state.office?.stopped, goal: state.goal ? { title: state.goal.title, pct: progress?.pct ?? 0 } : null, columns: counts, staff, inbox };
				const L = [`Office: ${data.office || '(unnamed)'}${data.stopped ? ' [STOPPED]' : ''}`,
					data.goal ? `Goal: ${data.goal.title} (${data.goal.pct}%)` : 'Goal: none',
					'Tasks: ' + (Object.keys(counts).map((c) => `${c} ${counts[c]}`).join(', ') || 'none'), 'Staff:'];
				for (const s of staff) L.push(`  ${s.name} (${s.role}) ${s.status}${s.task ? ` - ${s.task.id} ${s.task.title}` : ''}`);
				if (!staff.length) L.push('  none');
				L.push(`Inbox: ${inbox.length} open`);
				for (const i of inbox) L.push(`  ${i.id} [${i.kind}] ${i.text}`);
				say(data, L.join('\n'));
				return 0;
			}
			case 'run': {
				const goal = need(rest.join(' ').trim(), 'goal');
				const first = (await api('GET', '/api/state')).state;
				const advisor = Object.values(first.staff ?? {}).find((x) => x.role === 'Advisor' && !x.paused);
				// a team run (SPEC §8.4): the Advisor plans the goal into tasks and the office works them; the
				// run follows the goal bar and ends with a report. Without an Advisor (or with --role): one task.
				if (advisor && !opt.role) return await teamRun(goal);
				const { task } = await api('POST', '/api/tasks', taskBody(goal));
				const { state } = await api('GET', '/api/state');
				let goalSet = false;
				if (!state.goal) { await api('PUT', '/api/goal', { title: goal, taskIds: [task.id] }); goalSet = true; }
				if (!opt.wait) { say({ task, goalSet }, `Created ${task.id}: ${task.title}${goalSet ? ' (goal set)' : ''}`); return 0; }
				if (!opt.json) out(`Created ${task.id}: ${task.title}`);
				let last = '';
				for (;;) {
					const s = (await api('GET', '/api/state')).state;
					const t = s.tasks[task.id] ?? s.archived?.[task.id];
					if (!t) throw new Fail(`${task.id} disappeared`);
					const line = `${t.id} ${t.status}${t.assignee ? ` @${s.staff?.[t.assignee]?.name ?? t.assignee}` : ''}${t.progress?.done ? ` - ${t.progress.done}` : ''}`;
					if (line !== last && !opt.json) out(line);
					last = line;
					if (t.status === 'done' || t.status === 'cancelled') { if (opt.json) out(JSON.stringify({ task: t, report: report(s, [t.id]) })); else out(reportText(report(s, [t.id]))); return t.status === 'done' ? 0 : 1; }
					const q = openInbox(s).filter((i) => i.taskId === t.id);
					if (q.length || t.status === 'needs_user') {
						if (opt.json) out(JSON.stringify({ task: t, questions: q }));
						else for (const i of q) out(`Waiting on you: ${i.id} ${i.text}${i.options?.length ? ` [${i.options.join(' / ')}]` : ''}\n  terrarium answer ${i.id} "<answer>"`);
						return 2;
					}
					await sleep(pollMs);
				}
			}
			case 'task': {
				if (rest[0] !== 'add') throw new Fail('usage: terrarium task add "<title>"');
				const { task } = await api('POST', '/api/tasks', taskBody(need(rest.slice(1).join(' ').trim(), 'title'), opt.req ? { requirements: opt.req.map((text) => ({ text })) } : {}));
				say({ task }, `Created ${task.id}: ${task.title}`);
				return 0;
			}
			case 'inbox': {
				const items = openInbox((await api('GET', '/api/state')).state);
				say({ inbox: items }, items.length ? items.map((i) => `${i.id} [${i.kind}] ${i.taskId ?? ''} ${i.text}${i.options?.length ? ` (${i.options.join(' / ')})` : ''}`).join('\n') : 'Inbox is empty');
				return 0;
			}
			case 'answer': {
				const id = need(rest[0], 'inbox id (I-n)');
				await api('POST', `/api/inbox/${encodeURIComponent(id)}/answer`, { answer: need(rest.slice(1).join(' ').trim(), 'answer') });
				say({ ok: true }, `Answered ${id}`);
				return 0;
			}
			case 'stop': case 'resume':
				await api('POST', `/api/${cmd}`, {});
				say({ ok: true }, cmd === 'stop' ? 'Office stopped' : 'Office resumed');
				return 0;
			case 'import': {
				const file = need(rest[0], 'path to Board.md');
				let md;
				try { md = readFileSync(file, 'utf8'); } catch (e) { throw new Fail(`cannot read ${file}: ${e.message}`); }
				const { tasks, skipped } = parseBoard(md);
				if (opt['dry-run']) {
					say({ tasks, skipped }, tasks.map((t) => `${t.status === 'done' ? '[x]' : '[ ]'} ${t.sourceId ?? '-'} ${t.title}`).join('\n') + `\n${tasks.length} tasks, ${skipped} skipped (requests/orders/messages). Dry run: nothing created.`);
					return 0;
				}
				const ids = {}; // sourceId -> new id, so "after:" survives renumbering
				let n = 0;
				const todo = [...tasks];
				while (todo.length) {
					// create dependencies first; if nothing is ready (cycle or unknown ids) just take the next one
					const i = Math.max(0, todo.findIndex((x) => x.dependsOn.every((d) => ids[d] || !todo.some((y) => y.sourceId === d))));
					const [t] = todo.splice(i, 1);
					const body = { title: t.title, scope: t.scope, requirements: t.requirements, dependsOn: t.dependsOn.map((d) => ids[d]).filter(Boolean) };
					if (t.role) body.role = t.role;
					if (t.budgetMin) body.budgetMin = t.budgetMin;
					const { task } = await api('POST', '/api/tasks', body);
					if (t.status === 'done') await api('PATCH', `/api/tasks/${task.id}`, { status: 'done' });
					if (t.sourceId) ids[t.sourceId] = task.id;
					n++;
				}
				say({ created: n, skipped }, `Imported ${n} tasks (${skipped} requests/orders/messages skipped)`);
				return 0;
			}
			default: throw new Fail(`unknown command "${cmd}"\n\n${HELP}`);
		}
	} catch (e) {
		if (!(e instanceof Fail)) throw e;
		console.error(`terrarium: ${e.message}`);
		return e.code;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(`terrarium: ${e.message}`); process.exitCode = 1; }
}
