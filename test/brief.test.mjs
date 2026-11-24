import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brief } from '../lib/brief.js';

function fixture(noteCount = 2) {
  const notes = Array.from({ length: noteCount }, (_, i) => ({ id: `N-${i}`, section: 'conventions', text: `note ${i}`, by: 'user', ts: i }));
  return {
    roles: { Coder: { name: 'Coder', description: 'You write code. Never test your own work.' } },
    staff: { S1: { id: 'S1', name: 'Ada', role: 'Coder' } },
    notes: [
      ...notes,
      { id: 'N-s', section: 'gotchas', text: 'Watch src/store.js for corrupt lines', by: 'user', ts: 99 },
    ],
    tasks: {
      'T-1': {
        id: 'T-1', title: 'Add store reducer', priority: 1, description: 'Pure reducer.',
        requirements: [
          { text: 'events append', done: true, evidence: 'test ok' },
          { text: 'corrupt lines counted', done: false, evidence: '' },
        ],
        scope: ['lib/store.js'], route: ['Coder', 'Tester', 'Advisor'], stage: 1,
        budgetMin: 45, spentMin: 10, progress: { done: 'append', left: 'corrupt', tried: '' },
        history: [{ ts: 1, by: 'S1', text: 'Coder: passed — ready for tests' }],
      },
    },
  };
}

test('brief: role description comes before the task title', () => {
  const text = brief(fixture(), 'T-1', 'S1');
  const roleAt = text.indexOf('You write code.');
  const titleAt = text.indexOf('TASK T-1: Add store reducer');
  assert.ok(roleAt >= 0 && titleAt > roleAt);
});

test('brief: requirements checklist, scope, route stage and last hand-off', () => {
  const text = brief(fixture(), 'T-1', 'S1');
  assert.match(text, /- 0: \[x\] events append/);
  assert.doesNotMatch(text, /evidence: test ok/, 'evidence lives in the long doc, not the brief');
  assert.match(text, /- 1: \[ \] corrupt lines counted/);
  assert.match(text, /Scope: lib\/store\.js/);
  assert.match(text, /Route: Coder > \[Tester\] > Advisor \(stage 2 of 3\)/);
  assert.match(text, /Last step: Coder: passed — ready for tests/);
  assert.match(text, /Budget: 45 min, spent 10 min/);
});

test('brief: ends with hand-off instructions naming the four tools', () => {
  const lines = brief(fixture(), 'T-1', 'S1').trimEnd().split('\n');
  const tail = lines.slice(-6).join('\n');
  for (const tool of ['terrarium_hand_off', 'terrarium_progress', 'terrarium_check', 'terrarium_ask']) {
    assert.ok(tail.includes(tool), `missing ${tool}`);
  }
});

test('brief: handbook capped at 15, scope-mentioning notes first', () => {
  const text = brief(fixture(30), 'T-1', 'S1');
  const all = text.split('\n');
  const handbook = all.slice(all.indexOf('HANDBOOK') + 1, all.indexOf('', all.indexOf('HANDBOOK'))).filter(l => l.startsWith('- ['));
  assert.equal(handbook.length, 15);
  assert.equal(handbook[0], '- [gotchas] Watch src/store.js for corrupt lines');
  assert.equal(handbook[1], '- [conventions] note 29');
});

test('brief: unknown task throws', () => {
  assert.throws(() => brief(fixture(), 'T-404', 'S1'), /unknown task: T-404/);
});
