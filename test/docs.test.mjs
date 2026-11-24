import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/store.js'
import { openDocs } from '../lib/docs.js'

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'terrarium-docs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function office(t, opts = {}) {
  const dir = tmp(t)
  let clock = 1_000_000
  const store = openStore(join(dir, 'office.jsonl'), { now: () => clock, ...opts })
  const docs = openDocs(join(dir, 'docs'))
  store.subscribe((s, ev) => docs.record(s, ev))
  return { dir, store, docs, tick: ms => (clock += ms) }
}

test('the long doc keeps the full report and evidence; state keeps only the brief layer', (t) => {
  const { store, docs } = office(t)
  store.append('staff.hired', { id: 'S-1', name: 'Coder 1', role: 'Coder' }, 'user')
  store.append('task.created', { id: 'T-1', title: 'Net retries', description: 'Players drop.', requirements: [{ text: 'no drops', done: false }] }, 'user')
  store.append('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1')
  const longEvidence = 'npm test output\n' + 'ok\n'.repeat(400)
  store.append('task.checked', { id: 'T-1', index: 0, done: true, evidence: longEvidence }, 'S-1')
  const report = 'Changed src/net/session.ts to hold the slot for 5 s.\nDecision: keep the old retry count.'
  store.append('task.handed_off', { id: 'T-1', from: 'S-1', result: 'done', note: 'slot held on rejoin', report, evidence: 'all net tests pass' }, 'S-1')

  const t1 = store.state.tasks['T-1']
  assert.ok(t1.requirements[0].evidence.length <= 200, 'state evidence is clipped')
  assert.equal(t1.summary, 'slot held on rejoin')
  assert.ok(!JSON.stringify(store.state).includes('Decision: keep'), 'report is not in state')

  const doc = docs.read('T-1', { limit: 100_000 }).text
  assert.match(doc, /^# T-1 Net retries/)
  assert.match(doc, /Coder 1 · took it/)
  assert.ok(doc.includes(longEvidence.trim()), 'full evidence kept')
  assert.ok(doc.includes(report), 'full report kept')
  assert.ok(docs.outline('T-1').some(h => h.includes('handed off: done')))
})

test('reads are paged and can filter to one kind of section', (t) => {
  const { store, docs } = office(t)
  store.append('task.created', { id: 'T-1', title: 'Big' }, 'user')
  for (let i = 0; i < 50; i++) store.append('task.progress', { id: 'T-1', done: `step ${i}`, left: 'x', tried: '' }, 'user')
  store.append('task.handed_off', { id: 'T-1', from: 'user', result: 'done', note: 'final', report: 'the report' }, 'user')
  const first = docs.read('T-1', { limit: 500 })
  assert.equal(first.text.length, 500)
  assert.ok(first.more)
  const next = docs.read('T-1', { offset: 500, limit: 500 })
  assert.notEqual(next.text, first.text)
  const handoffs = docs.read('T-1', { section: 'handed off' }).text
  assert.ok(handoffs.includes('the report') && !handoffs.includes('step 3'))
})

test('snapshot archives old finished tasks and restarts fast from the snapshot', (t) => {
  const { dir, store, tick } = office(t, { snapshotEvery: 1e9, archiveAfterMs: 1000 })
  store.append('task.created', { id: 'T-1', title: 'old', route: ['Coder'], requirements: [{ text: 'a' }, { text: 'b' }] }, 'user')
  store.append('task.created', { id: 'T-2', title: 'needs T-1', dependsOn: ['T-1'] }, 'user')
  store.append('task.handed_off', { id: 'T-1', from: 'user', result: 'done', note: 'shipped' }, 'user')
  store.append('goal.set', { title: 'g', taskIds: ['T-1', 'T-2'] }, 'user')
  tick(5000)
  store.snapshot()

  assert.equal(store.state.tasks['T-1'], undefined, 'moved out of hot state')
  assert.deepEqual(store.state.archived['T-1'].status, 'done')
  assert.equal(store.state.archived['T-1'].weight, 2)
  assert.ok(existsSync(join(dir, 'office.jsonl.snap.json')))
  assert.equal(readdirSync(join(dir, 'office.jsonl.archive')).length, 1, 'old segment rotated out')
  assert.ok(!existsSync(join(dir, 'office.jsonl')), 'new segment starts empty')

  store.append('task.created', { id: 'T-3', title: 'after snapshot' }, 'user')
  const reopened = openStore(join(dir, 'office.jsonl'))
  assert.equal(reopened.state.rev, store.state.rev)
  assert.equal(reopened.state.tasks['T-3'].title, 'after snapshot')
  assert.equal(reopened.state.archived['T-1'].title, 'old')
})

test('hot history is capped', (t) => {
  const { store } = office(t)
  store.append('task.created', { id: 'T-1', title: 'x' }, 'user')
  for (let i = 0; i < 40; i++) store.append('task.updated', { id: 'T-1', patch: { priority: i % 4 } }, 'user')
  assert.equal(store.state.tasks['T-1'].history.length, 12)
})
