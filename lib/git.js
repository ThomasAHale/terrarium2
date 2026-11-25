// Per-task git worktrees and the merge queue (SPEC §6.5). Every git call is an argument list
// (never a shell string); only the user's own check command runs through a shell.
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, parse, basename } from 'node:path'

export const branchOf = (taskId) => `terrarium/${taskId}`
export const CODEX_HOOK_FILE = '.codex/hooks.json'

function git(args, { cwd, execFile = nodeExecFile } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stdout = String(stdout ?? ''); err.stderr = String(stderr ?? ''); reject(err) } else resolve(String(stdout).trim())
    })
  })
}

/** Top folder of the repository `dir` is in, or null when it is not a git repository. */
export async function repoRoot(dir, opts) {
  if (!dir || !existsSync(dir)) return null
  try { return await git(['rev-parse', '--show-toplevel'], { cwd: dir, ...opts }) } catch { return null }
}

/** Short worktree root on the repo's drive (C:\tw\<repo>): long Windows paths break checkouts. */
export const worktreeRoot = (repo) => join(parse(repo).root, 'tw', basename(repo))

/**
 * Create (or reuse) the worktree and branch for a task. Returns { path, branch }.
 * A task that goes back to Tasks keeps its branch, so the next person continues in the same worktree.
 */
export async function startWorktree(repo, taskId, { root = worktreeRoot(repo), ...opts } = {}) {
  const branch = branchOf(taskId)
  const path = join(root, taskId)
  if (existsSync(path)) return { path, branch }
  mkdirSync(root, { recursive: true })
  await git(['config', 'core.longpaths', 'true'], { cwd: repo, ...opts }).catch(() => {})
  const exists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, ...opts }).then(() => true, () => false)
  await git(exists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, 'HEAD'], { cwd: repo, ...opts })
  return { path, branch }
}

/** Commit whatever the agent left uncommitted in the worktree. Returns true when a commit was made. */
export async function commitAll(path, message, opts) {
  const dirty = await git(['status', '--porcelain'], { cwd: path, ...opts })
  if (!dirty) return false
  // Terrarium's per-run Codex hook file is never part of the work
  await git(['add', '-A', '--', '.', `:!${CODEX_HOOK_FILE}`], { cwd: path, ...opts })
  // nothing staged (the agent committed its own work, or only the hook file changed): nothing to commit
  try { await git(['diff', '--cached', '--quiet'], { cwd: path, ...opts }); return false } catch { /* staged changes: commit them */ }
  await git(['-c', 'user.name=Terrarium', '-c', 'user.email=terrarium@localhost', 'commit', '-m', message, '--no-verify'], { cwd: path, ...opts })
  return true
}

function runCheck(command, cwd, { spawn = nodeSpawn, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((resolve) => {
    // The project's own check command (e.g. "npm test"), set by the user: a shell is the point here.
    const child = spawn(command, { cwd, shell: true, windowsHide: true })
    let out = ''
    const keep = (c) => { out = (out + c).slice(-8000) } // the tail is what explains a failure
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    const timer = setTimeout(() => { child.kill(); keep('\n[check timed out]') }, timeoutMs)
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, output: String(e.message) }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output: out }) })
  })
}

/**
 * Merge a finished task's branch into the repo's current branch, one step at a time:
 * commit leftovers → rebase onto the current branch → run the check command → fast-forward → remove the worktree.
 * Returns { ok: true } or { ok: false, stage: 'rebase'|'check'|'merge', detail }.
 */
export async function mergeTask(repo, taskId, { path, check = '', message = taskId, ...opts } = {}) {
  const branch = branchOf(taskId)
  const target = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, ...opts })
  const wt = path && existsSync(path) ? path : null
  if (wt) await commitAll(wt, message, opts)
  if (wt) {
    try {
      await git(['-c', 'user.name=Terrarium', '-c', 'user.email=terrarium@localhost', 'rebase', target], { cwd: wt, ...opts })
    } catch (e) {
      const files = await git(['diff', '--name-only', '--diff-filter=U'], { cwd: wt, ...opts }).catch(() => '')
      await git(['rebase', '--abort'], { cwd: wt, ...opts }).catch(() => {})
      return { ok: false, stage: 'rebase', detail: files ? `conflicts in: ${files.split('\n').join(', ')}` : (e.stderr || e.message).slice(0, 2000) }
    }
    if (check.trim()) {
      const r = await runCheck(check, wt, opts)
      if (!r.ok) return { ok: false, stage: 'check', detail: r.output.slice(-2000) }
    }
  }
  const before = await git(['rev-parse', 'HEAD'], { cwd: repo, ...opts })
  try {
    await git(['merge', '--ff-only', branch], { cwd: repo, ...opts })
  } catch (e) {
    return { ok: false, stage: 'merge', detail: (e.stderr || e.message).slice(0, 2000) }
  }
  if (wt) await git(['worktree', 'remove', '--force', wt], { cwd: repo, ...opts }).catch(() => {})
  await git(['branch', '-d', branch], { cwd: repo, ...opts }).catch(() => {})
  const after = await git(['rev-parse', 'HEAD'], { cwd: repo, ...opts })
  return { ok: true, target, before, after }
}

/** Files the task's worktree changed relative to the project's current branch, committed or not. */
export async function changedFiles(repo, path, opts) {
  const target = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, ...opts })
  const committed = await git(['diff', '--name-only', `${target}...HEAD`], { cwd: path, ...opts }).catch(() => '')
  const pending = await git(['status', '--porcelain', '--untracked-files=all'], { cwd: path, ...opts }).catch(() => '')
  const files = new Set(committed.split('\n').filter(Boolean))
  for (const line of pending.split('\n')) if (line.trim()) files.add(line.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))
  files.delete(CODEX_HOOK_FILE)
  return [...files]
}

/** Runs the check command on the project itself (after a merge): { ok, output }. */
export const checkMain = (repo, check, opts) => runCheck(check, repo, opts)

/** Reverts a merged range on the project's branch as one revert commit per merged commit. */
export async function revertRange(repo, before, after, opts) {
  await git(['-c', 'user.name=Terrarium', '-c', 'user.email=terrarium@localhost', 'revert', '--no-edit', `${before}..${after}`], { cwd: repo, ...opts })
}

/** Files a merged range changed. */
export async function filesIn(repo, before, after, opts) {
  return (await git(['diff', '--name-only', `${before}..${after}`], { cwd: repo, ...opts }).catch(() => '')).split('\n').filter(Boolean)
}

/** Rebase a waiting task's branch onto the project's branch. Returns true, or false after aborting a conflict. */
export async function rebaseWorktree(repo, path, opts) {
  const target = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, ...opts })
  await commitAll(path, 'terrarium: work in progress before rebase', opts)
  try {
    await git(['-c', 'user.name=Terrarium', '-c', 'user.email=terrarium@localhost', 'rebase', target], { cwd: path, ...opts })
    return true
  } catch {
    await git(['rebase', '--abort'], { cwd: path, ...opts }).catch(() => {})
    return false
  }
}

/** Runs merges strictly one at a time. */
export function createMergeQueue() {
  let tail = Promise.resolve()
  return (job) => {
    const run = tail.then(job, job)
    tail = run.catch(() => {})
    return run
  }
}

/** Drop a task's worktree and its branch (a losing competition entry, SPEC §6.6). Missing ones are fine. */
export async function removeWorktree(repo, path, branch, opts) {
  if (path && existsSync(path)) await git(['worktree', 'remove', '--force', path], { cwd: repo, ...opts }).catch(() => {})
  await git(['worktree', 'prune'], { cwd: repo, ...opts }).catch(() => {})
  if (branch) await git(['branch', '-D', branch], { cwd: repo, ...opts }).catch(() => {})
}
