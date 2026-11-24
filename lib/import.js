// Planetarium 1.x Board.md -> Terrarium tasks. Pure: markdown in, plain objects out.
const SECTIONS = { tasks: 'task', queue: 'task', completed: 'done', requests: 'skip', orders: 'skip', messages: 'skip' };

const budget = (s) => {
	const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?$/i.exec(s.trim());
	return m && (m[1] || m[2]) ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : null;
};
const list = (s) => s.split(/[,;]/).map((x) => x.replace(/`/g, '').trim()).filter(Boolean);

export function parseBoard(markdown) {
	const tasks = [];
	let skipped = 0;
	let mode = null;
	for (const raw of String(markdown).split(/\r?\n/)) {
		const h = /^##\s+(.+?)\s*$/.exec(raw);
		if (h) { mode = SECTIONS[h[1].toLowerCase()] ?? null; continue; }
		const m = /^\s*[-*]\s+(?:\[([ xX])\]\s+)?(.+)$/.exec(raw);
		if (!m || !mode) continue;
		if (mode === 'skip') { skipped++; continue; }
		const [head, ...tags] = m[2].split(' · ').map((s) => s.trim());
		const id = /^([A-Za-z]+-\d+)\s+(.*)$/.exec(head);
		const task = {
			title: (id ? id[2] : head).replace(/^[:—-]\s*/, '').trim(), scope: [], role: '', dependsOn: [], budgetMin: null,
			requirements: [], status: mode === 'done' || m[1]?.toLowerCase() === 'x' ? 'done' : 'ready', sourceId: id ? id[1] : null,
		};
		for (const tag of tags) {
			const t = /^([a-z ]+?):\s*(.*)$/i.exec(tag);
			if (!t) continue;
			const v = t[2];
			switch (t[1].toLowerCase()) {
				case 'scope': task.scope = list(v); break;
				case 'role': task.role = v.replace(/`/g, '').trim(); break;
				case 'after': task.dependsOn = list(v); break;
				case 'budget': task.budgetMin = budget(v); break;
				case 'done when': task.requirements = [{ text: v.trim() }]; break;
			}
		}
		if (task.title) tasks.push(task);
	}
	return { tasks, skipped };
}
