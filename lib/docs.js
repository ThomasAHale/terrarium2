// Long layer: one append-only Markdown document per task with the whole process: the full
// description, every claim, progress update, check with its evidence, and each hand-off
// with the agent's full report. Never loaded into office state; read on demand, in pages.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const PAGE = 8000 // chars per read; about 2k tokens

const stamp = ts => new Date(ts).toISOString().slice(0, 16).replace('T', ' ')
const block = s => String(s ?? '').trim()

/** Markdown for one event, or '' when the event adds nothing to a task's record. */
export function entryFor(ev, state) {
  const d = ev.data ?? {}
  const who = state.staff[ev.by]?.name ?? ev.by
  const head = what => `\n## ${stamp(ev.ts)} · ${who} · ${what}\n`
  switch (ev.type) {
    case 'task.created': {
      const t = state.tasks[d.id] ?? d
      return `# ${t.id} ${t.title}\n` + head('created') +
        (block(t.description) ? `\n${block(t.description)}\n` : '') +
        (t.requirements?.length ? `\n**Done when**\n${t.requirements.map(r => `- ${r.text}`).join('\n')}\n` : '') +
        (t.scope?.length ? `\nScope: ${t.scope.join(', ')}\n` : '')
    }
    case 'task.claimed': return head(`took it (${state.staff[d.staffId]?.role ?? ''})`)
    case 'task.commented': return head('comment') + `\n${block(d.text)}\n`
    case 'task.updated': {
      const patch = d.patch ?? Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'id'))
      return head('updated') + '\n' + Object.entries(patch).map(([k, v]) => `- ${k}: ${JSON.stringify(v)}`).join('\n') + '\n'
    }
    case 'task.progress':
      return head('progress') + `\n- Done: ${block(d.done) || '-'}\n- Left: ${block(d.left) || '-'}\n- Tried: ${block(d.tried) || '-'}\n` +
        (block(d.detail) ? `\n${block(d.detail)}\n` : '')
    case 'task.checked': {
      const r = state.tasks[d.id]?.requirements?.[d.index]
      return head(`${d.done ? 'checked' : 'unchecked'} requirement ${d.index + 1}`) +
        `\n${r ? r.text : ''}\n` + (block(d.evidence) ? `\nEvidence:\n\n${block(d.evidence)}\n` : '')
    }
    case 'inbox.answered': {
      const item = state.inbox[d.id]
      return item ? head(`user answered ${item.kind}`) + `\n${block(item.text)}\n\nAnswer: ${block(d.answer)}\n` : ''
    }
    case 'task.handed_off':
      return head(`handed off: ${d.result}`) + `\n${block(d.note)}\n` +
        (block(d.report) ? `\n### Report\n\n${block(d.report)}\n` : '') +
        (block(d.evidence) ? `\n### Evidence\n\n${block(d.evidence)}\n` : '')
    default: return ''
  }
}

export function openDocs(dir) {
  const file = id => join(dir, `${id.replace(/[^\w-]/g, '_')}.md`)
  return {
    file,
    /** Store subscriber: appends the event's entry to its task's document. */
    record(state, ev) {
      const id = ev.type === 'inbox.answered' ? state.inbox[ev.data?.id]?.taskId : ev.data?.id
      if (!id || !(ev.type.startsWith('task.') || ev.type === 'inbox.answered')) return
      const text = entryFor(ev, state)
      if (!text) return
      mkdirSync(dir, { recursive: true })
      appendFileSync(file(id), text)
    },
    size(id) {
      return existsSync(file(id)) ? statSync(file(id)).size : 0
    },
    /** One page of the document. `section`: return only '## ' entries whose heading contains it. */
    read(id, { offset = 0, limit = PAGE, section = '' } = {}) {
      if (!existsSync(file(id))) return { text: '', offset: 0, total: 0, more: false }
      let text = readFileSync(file(id), 'utf8')
      if (section) {
        const needle = section.toLowerCase()
        text = text.split(/\n(?=## )/).filter(p => p.startsWith('# ') || p.split('\n')[0].toLowerCase().includes(needle)).join('\n')
      }
      const page = text.slice(offset, offset + limit)
      return { text: page, offset, total: text.length, more: offset + limit < text.length }
    },
    /** Headings only: a table of contents to choose a section or offset from. */
    outline(id) {
      if (!existsSync(file(id))) return []
      return readFileSync(file(id), 'utf8').split('\n').filter(l => l.startsWith('#'))
    },
  }
}
