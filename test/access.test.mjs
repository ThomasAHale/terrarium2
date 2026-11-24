import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState } from '../lib/store.js'
import { view, can, taskAccess, reportsOf } from '../lib/access.js'

const task = (id, o = {}) => ({
  id, title: id, description: 'secret detail', requirements: [], priority: 2, assignee: null, builtBy: null,
  route: ['Coder', 'Tester', 'Advisor'], stage: 0, status: 'in_progress', dependsOn: [], scope: [], summary: `${id} sum`,
  progress: { done: '', left: '', tried: '' }, history: [], ...o,
})

function office() {
  const s = initialState()
  s.roles = { Coder: { name: 'Coder' }, Tester: { name: 'Tester' }, Advisor: { name: 'Advisor' }, Lead: { name: 'Lead' } }
  s.staff = {
    A: { id: 'A', name: 'Advisor', role: 'Advisor' },
    L: { id: 'L', name: 'Lead', role: 'Lead', reportsTo: 'A' },
    C1: { id: 'C1', name: 'Coder 1', role: 'Coder', reportsTo: 'L' },
    C2: { id: 'C2', name: 'Coder 2', role: 'Coder', reportsTo: 'A' },
    T1: { id: 'T1', name: 'Tester 1', role: 'Tester', reportsTo: 'A' },
  }
  s.tasks = {
    'T-1': task('T-1', { assignee: 'C1', builtBy: 'C1', dependsOn: ['T-2'] }),
    'T-2': task('T-2', { assignee: 'C2', builtBy: 'C2' }),
    'T-3': task('T-3', { assignee: 'C2', builtBy: 'C2' }),
    'T-4': task('T-4', { status: 'ready', stage: 1, builtBy: 'C2' }), // waiting for a Tester
  }
  s.inbox = { 'I-1': { id: 'I-1', from: 'C1', text: 'mine' }, 'I-2': { id: 'I-2', from: 'C2', text: 'theirs' } }
  s.notes = [
    { id: 'N-1', section: 'gotchas', text: 'everyone', roles: [] },
    { id: 'N-2', section: 'decisions', text: 'advisor only', roles: ['Advisor'] },
  ]
  return s
}

test('a coder sees its own task in full, a dependency as a stub, unrelated work not at all', () => {
  const v = view(office(), 'C1')
  assert.equal(v.tasks['T-1'].description, 'secret detail')
  assert.deepEqual(v.tasks['T-2'], { id: 'T-2', title: 'T-2', status: 'in_progress', priority: 2, summary: 'T-2 sum' })
  assert.equal(v.tasks['T-3'], undefined)
  assert.equal(v.tasks['T-4'], undefined, 'a Tester-stage task is not a Coder\'s to see')
})

test('a tester sees work waiting for testing, and can never claim the test of its own build', () => {
  const s = office()
  assert.equal(taskAccess(s, 'T1', s.tasks['T-4']), 'full')
  assert.ok(can(s, 'T1', 'claim', s.tasks['T-4']))
  s.tasks['T-4'].builtBy = 'T1'
  assert.equal(taskAccess(s, 'T1', s.tasks['T-4']), 'full', 'builders still see their own work')
  assert.ok(!can(s, 'T1', 'claim', s.tasks['T-4']))
})

test('view hides other people\'s inbox items, restricted notes and other roles', () => {
  const v = view(office(), 'C1')
  assert.deepEqual(Object.keys(v.inbox), ['I-1'])
  assert.deepEqual(v.notes.map(n => n.id), ['N-1'])
  assert.deepEqual(Object.keys(v.roles), ['Coder'])
  assert.deepEqual(Object.keys(v.staff.C2), ['id', 'name', 'role', 'status'])
})

test('advisor and user get the real state, unfiltered', () => {
  const s = office()
  assert.equal(view(s, 'A'), s)
  assert.equal(view(s, 'user'), s)
})

test('a lead sees its whole team\'s work', () => {
  const s = office()
  assert.deepEqual([...reportsOf(s, 'L')], ['C1'])
  assert.equal(taskAccess(s, 'L', s.tasks['T-1']), 'full')
  assert.equal(taskAccess(s, 'L', s.tasks['T-2']), 'none')
})

test('write permissions follow roles', () => {
  const s = office()
  assert.ok(can(s, 'C1', 'work', s.tasks['T-1']))
  assert.ok(!can(s, 'C1', 'work', s.tasks['T-2']), 'only the assignee works a task')
  assert.ok(can(s, 'A', 'work', s.tasks['T-2']), 'advisor can act on any task')
  assert.ok(!can(s, 'C1', 'edit_requirements', s.tasks['T-1']), 'builders cannot loosen their own task')
  assert.ok(can(s, 'L', 'edit_requirements', s.tasks['T-1']))
  assert.ok(!can(s, 'L', 'edit_requirements', s.tasks['T-2']), 'a lead only edits its own area')
  assert.ok(!can(s, 'C1', 'manage_staff') && can(s, 'A', 'manage_staff') && can(s, 'user', 'manage_staff'))
  assert.ok(can(s, 'C1', 'create_task') && can(s, 'C1', 'add_note'))
  assert.ok(can(s, 'C1', 'read_long', s.tasks['T-1']) && !can(s, 'C1', 'read_long', s.tasks['T-2']), 'stubs do not unlock the long doc')
  s.staff.C1.paused = true
  assert.ok(!can(s, 'C1', 'work', s.tasks['T-1']), 'paused staff cannot act')
  assert.ok(!can(s, 'nobody', 'create_task'))
})
