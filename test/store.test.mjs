import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA, initialState, openStore, reduce } from '../lib/store.js'

const ev = (type, data = {}, by = 'user', ts = 1000) => ({ v: SCHEMA, id: 'e0', ts, type, by, data })
const run = (events) => events.reduce(reduce, initialState())

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'terrarium-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('task.created fills defaults and advances seq', () => {
  const before = initialState()
  const s = reduce(before, ev('task.created', { id: 'T-1', title: 'Fix shop' }))
  const t = s.tasks['T-1']
  assert.equal(t.priority, 2)
  assert.deepEqual(t.route, ['Coder', 'Tester', 'Advisor'])
  assert.equal(t.stage, 0)
  assert.equal(t.status, 'ready')
  assert.equal(t.builtBy, null)
  assert.equal(t.attempts, 0)
  assert.deepEqual(t.dependsOn, [])
  assert.equal(s.seq.T, 1)
  assert.deepEqual(before, initialState(), 'reduce must not mutate its input')
  const after = reduce(s, ev('nope.type', {}))
  assert.equal(after.rev, s.rev + 1, 'every event counts toward rev')
  assert.deepEqual({ ...after, rev: s.rev }, s, 'unknown types change nothing else')
})

test('task.created with a higher id moves seq.T forward', () => {
  const s = run([ev('task.created', { id: 'T-7', title: 'x' })])
  assert.equal(s.seq.T, 7)
  const lower = run([ev('task.created', { id: 'T-7', title: 'x' }), ev('task.created', { id: 'T-3', title: 'y' })])
  assert.equal(lower.seq.T, 7)
})

test('claim sets builtBy at stage 0 only', () => {
  const s = run([
    ev('task.created', { id: 'T-1', title: 'x' }),
    ev('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1', 2000),
  ])
  const t = s.tasks['T-1']
  assert.equal(t.assignee, 'S-1')
  assert.equal(t.status, 'in_progress')
  assert.equal(t.startedAt, 2000)
  assert.equal(t.builtBy, 'S-1')

  const later = run([
    ev('task.created', { id: 'T-1', title: 'x' }),
    ev('task.handed_off', { id: 'T-1', from: 'S-1', result: 'done', note: 'ok' }, 'S-1'),
    ev('task.claimed', { id: 'T-1', staffId: 'S-2' }, 'S-2'),
  ])
  assert.equal(later.tasks['T-1'].builtBy, null)
  assert.equal(later.tasks['T-1'].assignee, 'S-2')
})

test('hand-off done advances stage and finishes at end of route', () => {
  const s0 = run([ev('task.created', { id: 'T-1', title: 'x' })])
  const s1 = reduce(s0, ev('task.handed_off', { id: 'T-1', from: 'S-1', result: 'done', note: 'built' }))
  assert.equal(s1.tasks['T-1'].stage, 1)
  assert.equal(s1.tasks['T-1'].status, 'ready')
  assert.equal(s1.tasks['T-1'].history.at(-1).text, 'S-1: done — built')

  const s2 = reduce(s1, ev('task.handed_off', { id: 'T-1', from: 'S-2', result: 'passed', note: '' }))
  assert.equal(s2.tasks['T-1'].stage, 2)
  assert.equal(s2.tasks['T-1'].status, 'ready')

  const s3 = reduce(s2, ev('task.handed_off', { id: 'T-1', from: 'S-3', result: 'done', note: '' }))
  assert.equal(s3.tasks['T-1'].stage, 3)
  assert.equal(s3.tasks['T-1'].status, 'done')
})

test('failed sends back to builtBy with attempts+1 and stage 0', () => {
  const s = run([
    ev('task.created', { id: 'T-1', title: 'x' }),
    ev('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1'),
    ev('task.handed_off', { id: 'T-1', from: 'S-1', result: 'done', note: 'built' }, 'S-1'),
    ev('task.claimed', { id: 'T-1', staffId: 'S-2' }, 'S-2'),
    ev('task.handed_off', { id: 'T-1', from: 'S-2', result: 'failed', note: 'crash on reconnect', evidence: 'log.txt' }, 'S-2'),
  ])
  const t = s.tasks['T-1']
  assert.equal(t.attempts, 1)
  assert.equal(t.stage, 0)
  assert.equal(t.status, 'ready')
  assert.equal(t.assignee, 'S-1')
  // evidence is long-layer data (lib/docs.js); hot history keeps only the line
  assert.deepEqual(t.history.at(-1), { ts: 1000, by: 'S-2', text: 'S-2: failed — crash on reconnect' })
  assert.equal(t.summary, 'crash on reconnect')
})

test('needs_user, then inbox answer returns task to ready', () => {
  const s = run([
    ev('task.created', { id: 'T-1', title: 'x' }),
    ev('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1'),
    ev('task.handed_off', { id: 'T-1', from: 'S-1', result: 'needs_user', note: 'which db?' }, 'S-1'),
    ev('inbox.added', { id: 'I-1', kind: 'question', taskId: 'T-1', from: 'S-1', text: 'which db?' }, 'S-1'),
  ])
  assert.equal(s.tasks['T-1'].status, 'needs_user')
  assert.equal(s.inbox['I-1'].answer, null)
  const answered = reduce(s, ev('inbox.answered', { id: 'I-1', answer: 'postgres' }))
  assert.equal(answered.tasks['T-1'].status, 'ready')
  assert.equal(answered.inbox['I-1'].answer, 'postgres')
})

test('staff.left requeues their in-progress tasks', () => {
  const s = run([
    ev('staff.hired', { id: 'S-1', name: 'Ann', role: 'Coder' }),
    ev('task.created', { id: 'T-1', title: 'x' }),
    ev('task.claimed', { id: 'T-1', staffId: 'S-1' }, 'S-1'),
    ev('staff.left', { id: 'S-1' }),
  ])
  assert.equal(s.staff['S-1'], undefined)
  assert.equal(s.tasks['T-1'].status, 'ready')
  assert.equal(s.tasks['T-1'].assignee, null)
  assert.match(s.tasks['T-1'].history.at(-1).text, /S-1 left/)
})

test('persistence round-trip: reopened file gives the same state', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'nested', 'office.jsonl')
  const store = openStore(file, { now: () => 5000 })
  store.append('office.set', { name: 'Test Office' }, 'user')
  store.append('task.created', { id: store.nextId('T'), title: 'first' }, 'user')
  store.append('task.created', { id: 'T-7', title: 'seventh' }, 'user')
  store.append('task.claimed', { id: 'T-7', staffId: 'S-1' }, 'S-1')
  store.append('note.added', { section: 'gotchas', text: 'mind the port' }, 'user')

  const reopened = openStore(file)
  assert.deepEqual(reopened.state, store.state)
  assert.equal(reopened.state.office.name, 'Test Office')
  assert.equal(reopened.nextId('T'), 'T-8')
  assert.equal(reopened.state.tasks['T-7'].builtBy, 'S-1')
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 5)
})

test('subscribe is notified on append and can unsubscribe', (t) => {
  const store = openStore(join(tempDir(t), 'office.jsonl'))
  const seen = []
  const off = store.subscribe((state, event) => seen.push([state.seq.T, event.type]))
  store.append('task.created', { id: 'T-1', title: 'a' }, 'user')
  off()
  store.append('task.created', { id: 'T-2', title: 'b' }, 'user')
  assert.deepEqual(seen, [[1, 'task.created']])
})

test('missing file is an empty state', (t) => {
  const s = openStore(join(tempDir(t), 'absent.jsonl')).state
  assert.deepEqual(s, initialState())
})

test('corrupt lines are skipped and counted, and appends after a torn line stay readable', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'office.jsonl')
  const good = JSON.stringify(ev('task.created', { id: 'T-1', title: 'kept' }))
  // no trailing newline: a crash mid-write
  writeFileSync(file, `${good}\nnot json\n{"no":"type"}\n{"partial`)

  const store = openStore(file)
  assert.equal(store.state.corruptLines, 3)
  assert.equal(store.state.tasks['T-1'].title, 'kept')

  store.append('task.created', { id: 'T-2', title: 'after crash' }, 'user')
  const reopened = openStore(file)
  assert.equal(reopened.state.tasks['T-2'].title, 'after crash')
  assert.equal(reopened.state.corruptLines, 3)
})

test('answering a sign-off approves or cancels the proposed task', () => {
  const s = run([
    ev('task.created', { id: 'T-1', title: 'a', status: 'proposed' }),
    ev('task.created', { id: 'T-2', title: 'b', status: 'proposed' }),
    ev('inbox.added', { id: 'I-1', kind: 'signoff', taskId: 'T-1' }),
    ev('inbox.added', { id: 'I-2', kind: 'signoff', taskId: 'T-2' }),
    ev('inbox.answered', { id: 'I-1', answer: 'approve' }),
    ev('inbox.answered', { id: 'I-2', answer: 'reject' }),
  ])
  assert.equal(s.tasks['T-1'].status, 'ready')
  assert.equal(s.tasks['T-2'].status, 'cancelled')
})

test('audit fixes: routes follow the role, freed work on leave, sign-off replies, retry resets the ladder', () => {
  const s = run([
    ev('task.created', { id: 'T-1', title: 'r', role: 'Researcher' }),
    ev('task.created', { id: 'T-2', title: 'b', role: 'Builder' }),
    ev('staff.hired', { id: 'S-1', name: 'C', role: 'Coder' }),
    ev('task.created', { id: 'T-3', title: 'sent back', assignee: 'S-1', builtBy: 'S-1', status: 'ready' }),
    ev('staff.left', { id: 'S-1' }),
    ev('task.created', { id: 'T-4', title: 'p', status: 'proposed' }),
    ev('inbox.added', { id: 'I-1', kind: 'signoff', taskId: 'T-4' }),
    ev('inbox.answered', { id: 'I-1', answer: 'yes go ahead' }),
    ev('task.created', { id: 'T-5', title: 'f', status: 'needs_user', attempts: 4 }),
    ev('inbox.added', { id: 'I-2', kind: 'question', from: 'system', taskId: 'T-5' }),
    ev('inbox.answered', { id: 'I-2', answer: 'retry' }),
  ])
  assert.deepEqual(s.tasks['T-1'].route, ['Researcher', 'Advisor'])
  assert.deepEqual(s.tasks['T-2'].route, ['Builder', 'Tester', 'Advisor'])
  assert.equal(s.tasks['T-3'].assignee, null, 'a sent-back task is freed when its builder leaves')
  assert.equal(s.tasks['T-4'].status, 'proposed', 'a free-text reply does not cancel a sign-off')
  assert.equal(s.inbox['I-1'].answer, null, 'and the sign-off stays open')
  assert.equal(s.tasks['T-5'].attempts, 0)
  assert.equal(s.tasks['T-5'].status, 'ready')
})

test('budgets: the clock banks minutes when work stops, spend adds up per task and per day, budget answers act', () => {
  const at = (type, data, ts, by = 'user') => ({ v: SCHEMA, id: 'e0', ts, type, by, data })
  const day = Date.UTC(2026, 10, 24, 12)
  const s = run([
    at('task.created', { id: 'T-1', title: 'x', budgetMin: 30 }, day),
    at('task.claimed', { id: 'T-1', staffId: 'S-1' }, day),
    at('task.spend', { id: 'T-1', usd: 0.25 }, day + 1000),
    at('task.handed_off', { id: 'T-1', from: 'Coder', result: 'done', note: 'x' }, day + 12 * 60_000),
    at('task.spend', { id: 'T-1', usd: 0.5 }, day + 13 * 60_000),
    at('inbox.added', { id: 'I-1', kind: 'budget', taskId: 'T-1' }, day),
    at('inbox.answered', { id: 'I-1', answer: '+30 min' }, day),
    at('inbox.added', { id: 'I-2', kind: 'budget', taskId: null }, day),
    at('inbox.answered', { id: 'I-2', answer: 'Raise by $5' }, day),
  ])
  assert.equal(s.tasks['T-1'].spentMin, 12)
  assert.equal(s.tasks['T-1'].startedAt, null)
  assert.equal(s.tasks['T-1'].spentUsd, 0.75)
  assert.deepEqual(s.spend, { day: '2026-11-24', usd: 0.75 })
  assert.equal(s.tasks['T-1'].budgetMin, 60)
  assert.equal(s.office.dailyBudgetUsd, undefined, 'an old daily-cap answer changes nothing')
  const next = run([at('task.spend', { id: 'T-1', usd: 1 }, day), at('task.spend', { id: 'T-1', usd: 2 }, day + 86_400_000)])
  assert.deepEqual(next.spend, { day: '2026-11-25', usd: 2 }, 'a new day starts from zero')
})

test('inbox items keep at most 4 sentences and 500 characters', async () => {
  const { inboxText } = await import('../lib/store.js')
  assert.equal(inboxText('One. Two? Three! Four. Five. Six.'), 'One. Two? Three! Four. …')
  assert.equal(inboxText('v1.2 is out. Ship it'), 'v1.2 is out. Ship it')
  assert.equal(inboxText('x'.repeat(900)).length, 500)
})
