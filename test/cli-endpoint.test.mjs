// lib/cli-endpoint.js: Claude Code / Codex served as an OpenAI-compatible, streamed chat endpoint.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chatPrompt, parseReply, handleChat } from '../lib/cli-endpoint.js'

test('the conversation, earlier tool calls and their results become one transcript with the tool protocol', () => {
  const p = chatPrompt({ messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: [{ type: 'text', text: 'Weather?' }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'sunny' }],
    tools: [{ type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object' } } }] })
  assert.equal(p.system, 'Be terse.')
  assert.match(p.prompt, /### User\nWeather\?[\s\S]*"name":"get_weather"[\s\S]*### Tool result \(c1\)\nsunny[\s\S]*- get_weather: w/)
})

test('a tool_calls block becomes OpenAI tool calls; anything else is the answer', () => {
  const r = parseReply('Checking.\n```tool_calls\n[{"name":"get_weather","arguments":{"city":"Paris"}}]\n```')
  assert.equal(r.text, 'Checking.')
  assert.deepEqual(r.toolCalls.map((c) => [c.function.name, c.function.arguments]), [['get_weather', '{"city":"Paris"}']])
  assert.deepEqual(parseReply('Just text').toolCalls, [])
})

test('streams OpenAI chunks: text, tool calls, finish reason, usage, [DONE]; errors come back as an error chunk', async (t) => {
  const replies = ['```tool_calls\n[{"name":"f","arguments":{}}]\n```', new Error('Failed to authenticate')]
  const server = createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => handleChat(req, res, { kind: 'codex', body: JSON.parse(b), run: async () => { const r = replies.shift(); if (r instanceof Error) throw r; return r } }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const post = async () => (await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', body: JSON.stringify({ model: 'default', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }) })).text()
  const ok = await post()
  assert.match(ok, /"tool_calls":\[\{"index":0,"id":"call_[^"]+","type":"function","function":\{"name":"f","arguments":"\{\}"\}\}\]/)
  assert.match(ok, /"finish_reason":"tool_calls"/)
  assert.match(ok, /"usage":\{"prompt_tokens"/)
  assert.ok(ok.trim().endsWith('data: [DONE]'))
  assert.match(await post(), /"error":\{"message":"Codex: Failed to authenticate"/)
})
