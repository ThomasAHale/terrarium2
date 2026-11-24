import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normScope, scopesOverlap, depsDone, wouldCycle, stageRole, canTake,
  inUseScopes, escalation, canEditRequirements,
} from '../lib/rules.js';

const staff = (id, role) => ({ id, name: id, role, status: 'idle', paused: false });
const task = (o = {}) => ({
  id: 'T-1', route: ['Coder', 'Tester', 'Advisor'], stage: 0, status: 'ready',
  dependsOn: [], scope: [], builtBy: null, assignee: null, ...o,
});

test('normScope lower-cases, flips slashes, strips ./ and trailing /', () => {
  assert.equal(normScope('.\\Src\\Net\\'), 'src/net');
  assert.equal(normScope('  ./App:Studio '), 'app:studio');
});

test('literal paths overlap when equal or one is a directory prefix', () => {
  assert.equal(scopesOverlap(['src/net'], ['src/net']), true);
  assert.equal(scopesOverlap(['src/net'], ['src/net/a.ts']), true);
  assert.equal(scopesOverlap(['src/net/a.ts'], ['src/net']), true);
  assert.equal(scopesOverlap(['src/net'], ['src/network/a.ts']), false);
  assert.equal(scopesOverlap(['src/a.ts'], ['src/b.ts']), false);
});

test('glob against literal path', () => {
  assert.equal(scopesOverlap(['src/**'], ['src/net/a.ts']), true);
  assert.equal(scopesOverlap(['src/net/*.ts'], ['src/net/a.ts']), true);
  assert.equal(scopesOverlap(['src/?/x.ts'], ['src/a/x.ts']), true);
  assert.equal(scopesOverlap(['src/**/x.ts'], ['src/x.ts']), true);
  assert.equal(scopesOverlap(['src/net/*'], ['src/net']), true); // dir holds the glob's matches
  assert.equal(scopesOverlap(['src/net/*.ts'], ['src/net/deep/a.ts']), false);
  assert.equal(scopesOverlap(['src/ui/**'], ['src/net/a.ts']), false);
  assert.equal(scopesOverlap(['src/?/x.ts'], ['src/ab/x.ts']), false);
  assert.equal(scopesOverlap(['src/*'], ['lib/a.ts']), false);
});

test('glob against glob compares fixed prefixes', () => {
  assert.equal(scopesOverlap(['src/**'], ['src/net/**']), true);
  assert.equal(scopesOverlap(['src/net/*.ts'], ['src/net/a/**']), true);
  assert.equal(scopesOverlap(['src/a/**'], ['src/b/**']), false);
});

test('Windows-style paths overlap like POSIX ones', () => {
  assert.equal(scopesOverlap(['Src\\Net\\A.ts'], ['src/net/a.ts']), true);
  assert.equal(scopesOverlap(['SRC\\**'], ['src/net/A.TS']), true);
});

test('app scopes overlap only with the same app, case-insensitively', () => {
  assert.equal(scopesOverlap(['app:Studio'], ['app:studio']), true);
  assert.equal(scopesOverlap(['app:Studio'], ['app:Other']), false);
  assert.equal(scopesOverlap(['app:Studio'], ['src/app']), false);
  assert.equal(scopesOverlap(['app:Studio'], ['src/**']), false);
});

test('empty scope lists never overlap', () => {
  assert.equal(scopesOverlap([], ['src/**']), false);
  assert.equal(scopesOverlap(['src/**'], []), false);
});

test('depsDone needs every dependency to exist and be done', () => {
  const tasks = { a: task({ id: 'a', status: 'done' }), b: task({ id: 'b', status: 'ready' }) };
  assert.equal(depsDone(task({ dependsOn: [] }), tasks), true);
  assert.equal(depsDone(task({ dependsOn: ['a'] }), tasks), true);
  assert.equal(depsDone(task({ dependsOn: ['a', 'b'] }), tasks), false);
  assert.equal(depsDone(task({ dependsOn: ['zzz'] }), tasks), false);
});

test('wouldCycle detects self, direct and transitive loops', () => {
  const tasks = {
    a: task({ id: 'a', dependsOn: [] }),
    b: task({ id: 'b', dependsOn: ['a'] }),
    c: task({ id: 'c', dependsOn: ['b'] }),
  };
  assert.equal(wouldCycle(tasks, 'x', ['x']), true);
  assert.equal(wouldCycle(tasks, 'b', ['a']), false); // b already depends on a, no loop
  assert.equal(wouldCycle(tasks, 'a', ['b']), true);
  assert.equal(wouldCycle(tasks, 'a', ['c']), true);
  assert.equal(wouldCycle(tasks, 'd', ['c']), false);
});

test('stageRole reads route at stage, null past the end', () => {
  assert.equal(stageRole(task({ stage: 1 })), 'Tester');
  assert.equal(stageRole(task({ stage: 3 })), null);
});

test('canTake matches role, General takes all but Advisor', () => {
  assert.equal(canTake(staff('c1', 'Coder'), task()), true);
  assert.equal(canTake(staff('t1', 'Tester'), task()), false);
  assert.equal(canTake(staff('g1', 'General'), task()), true);
  assert.equal(canTake(staff('g1', 'General'), task({ stage: 2 })), false);
  assert.equal(canTake(staff('a1', 'Advisor'), task({ stage: 2 })), true);
  assert.equal(canTake(staff('c1', 'Coder'), task({ stage: 9 })), false);
});

test('nobody tests or reviews their own work', () => {
  const own = task({ stage: 1, builtBy: 't1' });
  assert.equal(canTake(staff('t1', 'Tester'), own), false);
  assert.equal(canTake(staff('t2', 'Tester'), own), true);
  // the builder may still take their own build stage
  assert.equal(canTake(staff('c1', 'Coder'), task({ builtBy: 'c1' })), true);
});

test('escalation thresholds', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(escalation), ['retry', 'retry', 'stronger', 'advisor', 'user', 'user']);
});

test('only user, Advisor or Lead may edit requirements', () => {
  const state = { staff: { a1: staff('a1', 'Advisor'), l1: staff('l1', 'Lead'), c1: staff('c1', 'Coder') } };
  assert.equal(canEditRequirements('user', state), true);
  assert.equal(canEditRequirements('a1', state), true);
  assert.equal(canEditRequirements('l1', state), true);
  assert.equal(canEditRequirements('c1', state), false);
  assert.equal(canEditRequirements('constructor', state), false);
});

test('inUseScopes lists scopes of in-progress tasks only', () => {
  const state = {
    tasks: {
      a: task({ id: 'a', status: 'in_progress', scope: ['src/a/**'] }),
      b: task({ id: 'b', status: 'ready', scope: ['src/b/**'] }),
    },
  };
  assert.deepEqual(inUseScopes(state), [['src/a/**']]);
});

test('a Reviewer may take the final Advisor stage', async () => {
  const { canTake } = await import('../lib/rules.js');
  const t = { route: ['Coder', 'Tester', 'Advisor'], stage: 2, builtBy: 'C' };
  assert.ok(canTake({ id: 'R', role: 'Reviewer' }, t));
  assert.ok(!canTake({ id: 'G', role: 'General' }, t));
});

test('scopeViolation: writes inside the scope pass; outside the scope or the task folder are refused', async () => {
  const { scopeViolation, isWriteTool } = await import('../lib/rules.js');
  const t = { id: 'T-1', scope: ['src/net/**', 'app:Studio'] };
  const wt = 'C:/tw/p/T-1';
  assert.equal(scopeViolation(t, wt + '/src/net/a.ts', wt), null);
  assert.equal(scopeViolation(t, wt.split('/').join(String.fromCharCode(92)) + String.fromCharCode(92) + 'src' + String.fromCharCode(92) + 'net' + String.fromCharCode(92) + 'a.ts', wt), null, 'Windows separators');
  assert.match(scopeViolation(t, wt + '/src/ui/b.ts', wt), /src[/]ui[/]b[.]ts is outside T-1's scope/);
  assert.match(scopeViolation(t, 'D:/elsewhere/x.ts', wt), /outside this task's folder/);
  assert.equal(scopeViolation({ id: 'T-2', scope: [] }, 'anything', 'C:/x'), null, 'no scope, no restriction');
  assert.ok(isWriteTool('Edit') && !isWriteTool('Read'));
});

test('writtenFiles: Claude Code file_path, dsh apply_patch input, Codex apply_patch command (string or argv)', async () => {
  const { writtenFiles } = await import('../lib/rules.js')
  assert.deepEqual(writtenFiles({ file_path: 'a.ts' }), ['a.ts'])
  assert.deepEqual(writtenFiles({ input: '*** Begin Patch\n*** Update File: src/x.ts\n*** End Patch' }), ['src/x.ts'])
  assert.deepEqual(writtenFiles({ command: '*** Begin Patch\n*** Add File: docs/b.md\n+z\n*** End Patch' }), ['docs/b.md'])
  assert.deepEqual(writtenFiles({ command: ['apply_patch', '*** Begin Patch\n*** Delete File: c.txt\n*** End Patch'] }), ['c.txt'])
})
