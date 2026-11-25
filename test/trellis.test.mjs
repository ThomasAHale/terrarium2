// lib/trellis.js against a fake TRELLIS.2 Space speaking Gradio's queue protocol.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { imageTo3d, SPACE } from '../lib/trellis.js'

function fakeSpace({ quota = false } = {}) {
  const calls = []
  const names = ['start_session', 'end_session', 'preprocess_image', 'image_to_3d', 'extract_glb']
  let pending = null
  const sse = (msgs) => new Response(new ReadableStream({ start(c) { for (const m of msgs) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(m)}\n\n`)); c.close() } }))
  const fetchImpl = async (url, init = {}) => {
    const u = String(url).replace(SPACE, '')
    calls.push([init.method ?? 'GET', u, init.headers?.authorization ?? ''])
    if (u === '/config') return Response.json({ dependencies: names.map((api_name, id) => ({ id: id + 10, api_name })) })
    if (u === '/gradio_api/upload') return Response.json(['/tmp/gradio/abc/cat.png'])
    if (u === '/gradio_api/queue/join') { pending = JSON.parse(init.body); return Response.json({ event_id: 'e' + pending.fn_index }) }
    if (u.startsWith('/gradio_api/queue/data')) {
      const name = names[pending.fn_index - 10]
      const done = (data, success = true, extra = {}) => ({ msg: 'process_completed', event_id: 'e' + pending.fn_index, success, output: { data, ...extra } })
      const out = name === 'preprocess_image' ? done([{ path: '/tmp/gradio/abc/prepared.png' }])
        : name === 'extract_glb' ? (quota ? done(null, false, { error: 'You have exceeded your ZeroGPU quota' }) : done([{ path: '/tmp/x/model.glb' }, { path: '/tmp/x/model.glb', url: SPACE + '/gradio_api/file=/tmp/x/model.glb' }]))
        : done([null, 'html'])
      return sse([{ msg: 'estimation', event_id: 'other', rank: 3 }, { msg: 'estimation', event_id: 'e' + pending.fn_index, rank: 1 }, out])
    }
    if (u.startsWith('/gradio_api/file=')) return new Response(Buffer.concat([Buffer.from('glTF'), Buffer.alloc(60)]))
    return new Response('nope', { status: 404 })
  }
  return { fetchImpl, calls }
}

test('image to 3D: upload, the four steps in one session, then the GLB is saved', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-trellis-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'cat.png'), 'png')
  const { fetchImpl, calls } = fakeSpace()
  const status = []
  const r = await imageTo3d({ image: join(dir, 'cat.png'), out: join(dir, 'assets', 'cat.glb'), resolution: '512', token: 'hf_x', fetchImpl, onStatus: (s) => status.push(s) })
  assert.equal(readFileSync(r.out).subarray(0, 4).toString(), 'glTF')
  const joins = calls.filter(([m, u]) => m === 'POST' && u.endsWith('/queue/join')).length
  assert.equal(joins, 4)
  assert.ok(calls.every(([, , a]) => a === 'Bearer hf_x'), 'the token goes on every request')
  assert.ok(status.includes('queued, position 1') && status.includes('generating at 512³'))
})

test('a used-up GPU quota says how to get more', async () => {
  const { fetchImpl } = fakeSpace({ quota: true })
  await assert.rejects(imageTo3d({ image: 'https://example.com/cat.png', out: join(tmpdir(), 'never.glb'), token: '', fetchImpl }), /ZeroGPU quota.*set HF_TOKEN/)
  await assert.rejects(imageTo3d({ image: 'x.png', out: 'y.glb', resolution: '2048', fetchImpl }), /512, 1024 or 1536/)
})
