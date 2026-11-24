import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectivePriority, candidates, pickNext, goalProgress, column } from '../lib/dispatcher.js';

const staff = (id, role, o = {}) => ({ id, name: id, role, status: 'idle', paused: false, ...o });
const task = (o = {}) => ({
  id: 'T', title: '', route: ['Coder', 'Tester', 'Advisor'], stage: 0, status: 'ready', priority: 2,
  requirements: [], dependsOn: [], scope: [], builtBy: null, assignee: null, createdAt: 0, ...o,
});
const state = (tasks, people, o = {}) => ({
  office: { stopped: false, ...o.office },
  staff: Object.fromEntries(people.map((p) => [p.id, p])),
  tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
  goal: null,
  ...o.extra,
});
const ids = (list) => list.map((t) => t.id);

const coder = staff('c1', 'Coder');
const people = [coder, staff('c2', 'Coder'), staff('t1', 'Tester'), staff('t2', 'Tester')];

test('effectivePriority bumps waiting hand-offs one level, floor 0', () => {
  assert.equal(effectivePriority(task({ priority: 2, stage: 0 })), 2);
  assert.equal(effectivePriority(task({ priority: 2, stage: 1 })), 1);
  assert.equal(effectivePriority(task({ priority: 0, stage: 1 })), 0);
});

test('candidates keeps only ready, takeable, unblocked, unassigned-or-mine tasks', () => {
  const s = state([
    task({ id: 'A' }),
    task({ id: 'B', route: ['Tester'] }),                 // wrong role
    task({ id: 'C', status: 'proposed' }),               // not ready
    task({ id: 'D', dependsOn: ['A'] }),                 // A not done
    task({ id: 'E', assignee: 'c2' }),                   // someone else's
    task({ id: 'F', assignee: 'c1' }),                   // mine
  ], people);
  assert.deepEqual(ids(candidates(s, 'c1')), ['F', 'A']);
});

test('a dependency that is done unlocks the task', () => {
  const s = state([task({ id: 'A', status: 'done' }), task({ id: 'D', dependsOn: ['A'] })], people);
  assert.deepEqual(ids(candidates(s, 'c1')), ['D']);
});

test('stopped office and paused staff get nothing', () => {
  const s = state([task({ id: 'A' })], people, { office: { stopped: true } });
  assert.deepEqual(candidates(s, 'c1'), []);
  assert.equal(pickNext(s, 'c1'), null);
  const p = state([task({ id: 'A' })], [staff('c1', 'Coder', { paused: true })]);
  assert.deepEqual(candidates(p, 'c1'), []);
});

test('nobody is offered their own build to test or review', () => {
  const s = state([task({ id: 'R', stage: 1, route: ['Coder', 'Tester'], builtBy: 't1' })], people);
  assert.deepEqual(candidates(s, 't1'), []);
  assert.deepEqual(ids(candidates(s, 't2')), ['R']);
});

test('scope conflicts with another person\'s in-progress task exclude the candidate', () => {
  const s = state([
    task({ id: 'busy', status: 'in_progress', assignee: 'c2', scope: ['src/net/**'] }),
    task({ id: 'clash', scope: ['src/net/a.ts'] }),
    task({ id: 'fine', scope: ['src/ui/**'] }),
    task({ id: 'app', scope: ['app:studio'] }),
  ], people);
  assert.deepEqual(ids(candidates(s, 'c1')), ['fine', 'app']);
  const withApp = state([
    task({ id: 'busy', status: 'in_progress', assignee: 'c2', scope: ['app:Studio'] }),
    task({ id: 'clash', scope: ['app:studio'] }),
  ], people);
  assert.deepEqual(candidates(withApp, 'c1'), []);
});

test('own in-progress scope does not block the same person', () => {
  const s = state([
    task({ id: 'mine', status: 'in_progress', assignee: 'c1', scope: ['src/net/**'] }),
    task({ id: 'next', scope: ['src/net/a.ts'] }),
  ], people);
  assert.deepEqual(ids(candidates(s, 'c1')), ['next']);
});

test('sort: assigned to me first, then priority', () => {
  const s = state([
    task({ id: 'urgent', priority: 0 }),
    task({ id: 'mineLow', priority: 3, assignee: 'c1' }),
  ], people);
  assert.deepEqual(ids(candidates(s, 'c1')), ['mineLow', 'urgent']);
  const p = state([task({ id: 'P2', priority: 2 }), task({ id: 'P1', priority: 1 })], people);
  assert.deepEqual(ids(candidates(p, 'c1')), ['P1', 'P2']);
});

test('sort: hand-off jumps ahead of equal-priority fresh work', () => {
  const s = state([
    task({ id: 'fresh', route: ['Tester'], stage: 0, priority: 2 }),
    task({ id: 'handoff', route: ['Coder', 'Tester'], stage: 1, priority: 2, builtBy: 'c1' }),
  ], people);
  assert.deepEqual(ids(candidates(s, 't1')), ['handoff', 'fresh']);
});

test('sort: tasks that unblock the most others next, then oldest', () => {
  const s = state([
    task({ id: 'idle', createdAt: 1 }),
    task({ id: 'hub', createdAt: 9 }),
    task({ id: 'w1', status: 'proposed', dependsOn: ['hub'] }),
    task({ id: 'w2', status: 'proposed', dependsOn: ['hub'] }),
  ], people);
  assert.deepEqual(ids(candidates(s, 'c1')), ['hub', 'idle']);
  const old = state([task({ id: 'new', createdAt: 5 }), task({ id: 'old', createdAt: 1 })], people);
  assert.deepEqual(ids(candidates(old, 'c1')), ['old', 'new']);
});

test('pickNext returns the head of candidates or null', () => {
  const s = state([task({ id: 'low', priority: 3 }), task({ id: 'top', priority: 0 })], people);
  assert.equal(pickNext(s, 'c1').id, 'top');
  assert.equal(pickNext(state([], people), 'c1'), null);
});

test('goalProgress is null without a goal', () => {
  assert.equal(goalProgress(state([], people)), null);
});

test('goalProgress weights tasks by requirement count', () => {
  const s = state([
    task({ id: 'A', status: 'in_progress', requirements: [{ done: true }, { done: false }] }), // 2 * 0.5
    task({ id: 'B', status: 'done', requirements: [{ done: true }] }),                       // 1 * 1
    task({ id: 'C', status: 'blocked' }),                                                    // 1 * 0 (no reqs)
    task({ id: 'D', status: 'cancelled' }),                                                  // left out
  ], people, { extra: { goal: { title: 'g', taskIds: ['A', 'B', 'C', 'D', 'gone'] } } });
  assert.deepEqual(goalProgress(s), { pct: 50, done: 1, inProgress: 1, blocked: 1, notStarted: 0, total: 3 });
});

test('goalProgress is 100 when all work is done and 0 for an empty goal', () => {
  const s = state([task({ id: 'A', status: 'done', requirements: [{ done: false }] })], people,
    { extra: { goal: { title: 'g', taskIds: ['A'] } } });
  assert.equal(goalProgress(s).pct, 100);
  const empty = state([], people, { extra: { goal: { title: 'g', taskIds: [] } } });
  assert.equal(goalProgress(empty).pct, 0);
});

test('column maps status and stage to board columns', () => {
  assert.equal(column(task({ status: 'done' })), 'done');
  assert.equal(column(task({ status: 'cancelled' })), 'cancelled');
  assert.equal(column(task({ status: 'proposed' })), 'proposed');
  assert.equal(column(task({ status: 'blocked' })), 'blocked');
  assert.equal(column(task({ status: 'needs_user' })), 'blocked');
  assert.equal(column(task({ status: 'failed' })), 'ready');
  assert.equal(column(task({ status: 'ready' })), 'ready');
  assert.equal(column(task({ status: 'in_progress' })), 'in_progress');
  assert.equal(column(task({ status: 'in_progress', stage: 1 })), 'testing');
  assert.equal(column(task({ status: 'ready', stage: 1 })), 'testing');
  assert.equal(column(task({ status: 'ready', stage: 2 })), 'review');
  assert.equal(column(task({ status: 'ready', stage: 2, route: ['Coder', 'Tester', 'Reviewer'] })), 'review');
});
