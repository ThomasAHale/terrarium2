// Image → 3D with Microsoft TRELLIS.2 (https://github.com/microsoft/TRELLIS.2), run on its public
// Hugging Face Space. One Gradio session carries the steps: remove the background, generate, export a
// GLB. Anonymous use has a small daily GPU quota; HF_TOKEN (a Hugging Face access token) raises it.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { basename, dirname, extname } from 'node:path'
import { randomBytes } from 'node:crypto'

export const SPACE = 'https://microsoft-trellis-2.hf.space'
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

/**
 * Generate a textured GLB from one image.
 * @param o.image  local image file, or an http(s) URL
 * @param o.out    where to write the .glb
 * @param o.resolution '512' | '1024' | '1536' (higher costs more GPU quota)
 * @returns { out, bytes, seconds }
 */
export async function imageTo3d({ image, out, resolution = '1024', seed = 0, decimation = 300000, textureSize = 2048,
  token = process.env.HF_TOKEN || '', fetchImpl = globalThis.fetch, onStatus = () => {}, signal } = {}) {
  if (!['512', '1024', '1536'].includes(String(resolution))) throw new Error('resolution must be 512, 1024 or 1536')
  const t0 = Date.now()
  const api = SPACE + '/gradio_api'
  const auth = token ? { authorization: `Bearer ${token}` } : {}
  const session = randomBytes(8).toString('hex')
  const get = async (url, init = {}) => {
    const r = await fetchImpl(url, { ...init, headers: { ...auth, ...(init.headers ?? {}) }, signal })
    if (!r.ok) throw new Error(`TRELLIS.2 Space: HTTP ${r.status} for ${url.replace(SPACE, '')}`)
    return r
  }
  // endpoints by name, so a reordered Space still works
  const config = await (await get(SPACE + '/config')).json()
  const fn = (name) => {
    const i = config.dependencies.findIndex((d) => d.api_name === name)
    if (i < 0) throw new Error(`TRELLIS.2 Space has no ${name} endpoint any more`)
    return config.dependencies[i].id ?? i
  }
  const run = async (name, data) => {
    const join = await (await get(`${api}/queue/join`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data, event_data: null, fn_index: fn(name), trigger_id: null, session_hash: session }) })).json()
    if (!join.event_id) throw new Error(`TRELLIS.2 ${name}: ${JSON.stringify(join).slice(0, 300)}`)
    const res = await get(`${api}/queue/data?session_hash=${session}`)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) throw new Error(`TRELLIS.2 ${name}: the Space closed the stream`)
        buf += dec.decode(value, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i).split('\n').find((l) => l.startsWith('data:'))
          buf = buf.slice(i + 2)
          if (!line) continue
          const m = JSON.parse(line.slice(5))
          if (m.event_id && m.event_id !== join.event_id) continue
          if (m.msg === 'estimation' && m.rank > 0) onStatus(`queued, position ${m.rank}`)
          if (m.msg === 'process_completed') {
            if (!m.success) throw new Error(`TRELLIS.2 ${name}: ${m.output?.error ?? 'failed'}${/quota/i.test(m.output?.error ?? '') && !token ? ' (set HF_TOKEN to a Hugging Face token for more quota)' : ''}`)
            return m.output.data
          }
        }
      }
    } finally { reader.cancel().catch(() => {}) }
  }

  let input
  if (/^https?:\/\//i.test(image)) input = { path: null, url: image, orig_name: basename(new URL(image).pathname) || 'image.png', meta: { _type: 'gradio.FileData' } }
  else {
    const name = basename(image)
    const form = new FormData()
    form.append('files', new Blob([readFileSync(image)], { type: MIME[extname(name).toLowerCase()] ?? 'image/png' }), name)
    const [path] = await (await get(`${api}/upload`, { method: 'POST', body: form })).json()
    input = { path, url: `${api}/file=${path}`, orig_name: name, mime_type: MIME[extname(name).toLowerCase()] ?? 'image/png', meta: { _type: 'gradio.FileData' } }
  }
  await run('start_session', [])
  onStatus('removing the background')
  const [prepared] = await run('preprocess_image', [input])
  onStatus(`generating at ${resolution}³`)
  // the Space's defaults for the three sampling stages (structure, shape, texture)
  await run('image_to_3d', [prepared, seed, String(resolution), 7.5, 0.7, 12, 5, 7.5, 0.5, 12, 3, 1, 0, 12, 3])
  onStatus('exporting GLB')
  const files = await run('extract_glb', [null, decimation, textureSize])
  const file = files[1] ?? files[0]
  const url = file?.url ?? (file?.path ? `${api}/file=${file.path}` : '')
  if (!url) throw new Error('TRELLIS.2 returned no GLB')
  const bytes = Buffer.from(await (await get(url)).arrayBuffer())
  if (bytes.subarray(0, 4).toString() !== 'glTF') throw new Error('TRELLIS.2 returned something that is not a GLB')
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, bytes)
  return { out, bytes: bytes.length, seconds: Math.round((Date.now() - t0) / 1000) }
}
