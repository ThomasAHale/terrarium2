// The result block (SPEC §7.1 "text brief in, JSON block out"): staff on a model without tool calling
// end their reply with a fenced JSON block, which Terrarium applies with the same events the tools use.
export const RESULTS = ['done', 'passed', 'failed', 'blocked', 'needs_user']

/** The last fenced ```json block (or bare {...} object) carrying a result, normalised; null when absent or invalid. */
export function parseResult(text) {
  const s = String(text ?? '')
  const candidates = [...s.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1])
  const bare = s.lastIndexOf('{"result"')
  if (bare >= 0) candidates.push(s.slice(bare, s.lastIndexOf('}') + 1))
  for (const c of candidates.reverse()) {
    let j
    try { j = JSON.parse(c) } catch { continue }
    if (!RESULTS.includes(j?.result)) continue
    return {
      result: j.result,
      note: String(j.note ?? '').slice(0, 400),
      report: String(j.report ?? ''),
      evidence: String(j.evidence ?? ''),
      checked: Array.isArray(j.checked) ? j.checked.map(Number).filter(Number.isInteger) : [],
      question: String(j.question ?? ''),
      options: Array.isArray(j.options) ? j.options.map(String).slice(0, 6) : [],
    }
  }
  return null
}

export const RESULT_PROTOCOL = [
  'If you have terrarium_* tools in this run, use them: terrarium_progress as you go, terrarium_check for each requirement you verify, and finish with terrarium_hand_off.',
  'Either way, end your final message with exactly one fenced JSON block (Terrarium uses it if you did not hand off with the tool):',
  '```json',
  '{"result": "done | passed | failed | blocked | needs_user", "note": "one line for the next person", "report": "what you did, decisions, files, commands, results", "evidence": "test output or other proof", "checked": [0, 1], "question": "only for needs_user", "options": ["only for needs_user"]}',
  '```',
  '"checked" lists the indexes of the requirements you verified. Builders: done when the requirements are met (commit your work in this folder). Testers and reviewers: passed or failed, never fix anything.',
].join('\n')
