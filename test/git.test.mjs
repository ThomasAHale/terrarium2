import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { repoRoot, startWorktree, commitAll, mergeTask, createMergeQueue, branchOf } from '../lib/git.js'

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tr-git-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const r = join(dir, 'project')
  execFileSync('git', ['init', '-q', '-b', 'main', r])
  writeFileSync(join(r, 'a.txt'), 'one\n')
  g(r, 'add', '-A'); g(r, 'commit', '-qm', 'init')
  return { r, root: join(dir, 'tw') }
}

test('worktree per task: created on a terrarium/ branch, reused, merged by fast-forward, then removed', async (t) => {
  const { r, root } = repo(t)
  const norm = (p) => p.split('\\').join('/').toLowerCase()
  assert.equal(norm(await repoRoot(r)), norm(r))
  assert.equal(await repoRoot(root), null, 'not a repo')
  const wt = await startWorktree(r, 'T-1', { root })
  assert.equal(wt.branch, branchOf('T-1'))
  assert.equal(g(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'terrarium/T-1')
  assert.deepEqual(await startWorktree(r, 'T-1', { root }), wt, 'reused')
  writeFileSync(join(wt.path, 'b.txt'), 'new\n') // left uncommitted: the merge commits it
  const out = await mergeTask(r, 'T-1', { path: wt.path, message: 'T-1: add b' })
  assert.equal(out.ok, true); assert.equal(out.target, 'main'); assert.notEqual(out.before, out.after, 'the merged range is reported')
  assert.equal(readFileSync(join(r, 'b.txt'), 'utf8').trim(), 'new') // autocrlf may add \r
  assert.ok(!existsSync(wt.path), 'worktree removed')
})

test('a conflict is reported with its files and leaves both sides intact', async (t) => {
  const { r, root } = repo(t)
  const wt = await startWorktree(r, 'T-2', { root })
  writeFileSync(join(wt.path, 'a.txt'), 'theirs\n'); await commitAll(wt.path, 'T-2')
  writeFileSync(join(r, 'a.txt'), 'mine\n'); g(r, 'commit', '-qam', 'main change')
  const out = await mergeTask(r, 'T-2', { path: wt.path })
  assert.equal(out.ok, false)
  assert.equal(out.stage, 'rebase')
  assert.match(out.detail, /a\.txt/)
  assert.equal(readFileSync(join(r, 'a.txt'), 'utf8').trim(), 'mine')
  assert.equal(g(wt.path, 'status', '--porcelain'), '', 'rebase aborted cleanly')
})

test('a failing check command blocks the merge', async (t) => {
  const { r, root } = repo(t)
  const wt = await startWorktree(r, 'T-3', { root })
  writeFileSync(join(wt.path, 'c.txt'), 'x\n')
  const out = await mergeTask(r, 'T-3', { path: wt.path, check: 'node -e "console.log(\'2 failing\'); process.exit(1)"' })
  assert.equal(out.stage, 'check')
  assert.match(out.detail, /2 failing/)
  assert.ok(!existsSync(join(r, 'c.txt')))
  assert.equal((await mergeTask(r, 'T-3', { path: wt.path, check: 'node -e "process.exit(0)"' })).ok, true)
})

test('the merge queue runs jobs one at a time, even when one fails', async () => {
  const q = createMergeQueue()
  const order = []
  const job = (n, ms, fail) => () => new Promise((res, rej) => setTimeout(() => { order.push(n); fail ? rej(new Error('x')) : res(n) }, ms))
  const a = q(job(1, 30)), b = q(job(2, 1, true)), c = q(job(3, 1))
  await Promise.allSettled([a, b, c])
  assert.deepEqual(order, [1, 2, 3])
})
