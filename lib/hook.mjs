#!/usr/bin/env node
// Claude Code hook → Terrarium (SPEC §7.3). Claude Code runs this for each hooked tool event with the
// event JSON on stdin; the URL (with this run's token) comes in TERRARIUM_HOOK_URL, not the command line.
// Terrarium answers allow or deny; deny exits 2 so Claude Code blocks the tool and shows the reason.
const url = process.env.TERRARIUM_HOOK_URL
let input = ''
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', async () => {
  if (!url) process.exit(0)
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: input || '{}', signal: AbortSignal.timeout(5000) })
    const out = await res.json().catch(() => ({}))
    if (out.decision === 'deny') {
      process.stderr.write(out.reason || 'Terrarium blocked this action.')
      process.exit(2)
    }
  } catch (e) {
    // Terrarium unreachable: let the agent work; the hand-off diff check still guards the scope
    process.stderr.write(`terrarium hook: ${e.message}\n`)
  }
  process.exit(0)
})
