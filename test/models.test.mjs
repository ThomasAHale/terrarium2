import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCommand, checkHealth, healthUrl, loadProfiles, placeholders,
  saveProfiles, settingArgs, startEngine, validateSetting,
} from '../lib/models.js';

test('placeholders: only standalone X and Y, case-sensitive', () => {
  assert.deepEqual(placeholders('-ngl 99'), []);
  assert.deepEqual(placeholders('--draft-max X --draft-min Y'), ['X', 'Y']);
  assert.deepEqual(placeholders('--draft-min Y --draft-max X'), ['X', 'Y']);
  assert.deepEqual(placeholders('--foo=X'), ['X']);
  assert.deepEqual(placeholders('XL'), []);
  assert.deepEqual(placeholders('x'), []);
  assert.deepEqual(placeholders('-m D:/X/model.gguf'), []);
});

test('settingArgs: replaces placeholders, keeps order, [] when disabled', () => {
  const s = { name: 'Spec', flag: '--spec-type ngram-mod --draft-max X --draft-min Y', type: 'variable', values: { X: '48', Y: '4' }, enabled: true };
  assert.deepEqual(settingArgs(s), ['--spec-type', 'ngram-mod', '--draft-max', '48', '--draft-min', '4']);
  assert.deepEqual(settingArgs({ ...s, enabled: false }), []);
  assert.deepEqual(settingArgs({ name: 'k', flag: '--foo=X', type: 'variable', values: { X: 'a b' }, enabled: true }), ['--foo=a b']);
  assert.deepEqual(settingArgs({ name: 'fa', flag: '--flash-attn', type: 'toggle', enabled: true }), ['--flash-attn']);
});

test('validateSetting: name, flag, type, placeholders and values', () => {
  assert.equal(validateSetting({ name: '', flag: '--x', type: 'toggle' }), 'name is required');
  assert.equal(validateSetting({ name: 'n', flag: ' ', type: 'toggle' }), 'flag is required');
  assert.equal(validateSetting({ name: 'n', flag: '--x', type: 'maybe' }), 'type must be toggle or variable');
  assert.equal(validateSetting({ name: 'n', flag: '--x', type: 'toggle' }), null);
  assert.match(validateSetting({ name: 'n', flag: '-ngl 99', type: 'variable', values: {} }), /needs X or Y/);
  assert.equal(validateSetting({ name: 'n', flag: '--a X --b Y', type: 'variable', values: { X: '1' } }), 'value for Y is required');
  assert.equal(validateSetting({ name: 'n', flag: '--a X --b Y', type: 'variable', values: { X: '1', Y: '2' } }), null);
});

test('buildCommand: llama.cpp, vllm and ollama argv with settings in order', () => {
  const settings = [
    { name: 'a', flag: '--draft-max X', type: 'variable', values: { X: '48' }, enabled: true },
    { name: 'b', flag: '--off', type: 'toggle', enabled: false },
    { name: 'c', flag: '--flash-attn', type: 'toggle', enabled: true },
  ];
  assert.deepEqual(buildCommand({ engine: 'llama.cpp', bin: 'C:/llama/llama-server.exe', file: 'm.gguf', port: 8080, settings }), {
    cmd: 'C:/llama/llama-server.exe',
    args: ['--host', '127.0.0.1', '--port', '8080', '-m', 'm.gguf', '--draft-max', '48', '--flash-attn'],
  });
  assert.deepEqual(buildCommand({ engine: 'vllm', file: 'Qwen', port: 8000, settings: [] }), {
    cmd: 'vllm', args: ['serve', 'Qwen', '--host', '127.0.0.1', '--port', '8000'],
  });
  assert.deepEqual(buildCommand({ engine: 'ollama', port: 11434, settings: [] }), { cmd: 'ollama', args: ['serve'] });
  assert.throws(() => buildCommand({ engine: 'llama.cpp', file: 'm.gguf', port: 1 }), /needs an engine binary/);
  assert.throws(() => buildCommand({ engine: 'nope', port: 1 }), /unknown engine/);
});

test('startEngine: injected spawn gets argv, no shell, and stop() kills', () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.pid = 4242;
    child.kill = () => { child.killed = true; return true; };
    return child;
  };
  const h = startEngine({ engine: 'ollama', port: 11434, settings: [] }, { spawn: fakeSpawn });
  assert.equal(h.pid, 4242);
  assert.deepEqual(calls[0].cmd, 'ollama');
  assert.deepEqual(calls[0].args, ['serve']);
  assert.equal(calls[0].opts.shell, undefined);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls[0].opts.windowsHide, true);
  h.stop();
});

test('checkHealth: true on ok, false on bad status or throw, never throws', async () => {
  const p = { engine: 'llama.cpp', bin: 'x', port: 8080 };
  assert.equal(healthUrl(p), 'http://127.0.0.1:8080/health');
  const seen = [];
  const ok = async (url, init) => { seen.push([url, init.signal instanceof AbortSignal]); return { ok: true }; };
  assert.equal(await checkHealth(p, { fetch: ok }), true);
  assert.deepEqual(seen, [['http://127.0.0.1:8080/health', true]]);
  assert.equal(await checkHealth(p, { fetch: async () => ({ ok: false, status: 503 }) }), false);
  assert.equal(await checkHealth(p, { fetch: async () => { throw new Error('ECONNREFUSED'); } }), false);
  assert.equal(await checkHealth(p, { fetch: (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))), timeoutMs: 10 }), false);
});

test('profiles round-trip through a file; missing or corrupt file gives []', () => {
  const dir = mkdtempSync(join(tmpdir(), 'terrarium-models-'));
  try {
    const file = join(dir, 'sub', 'models.json');
    assert.deepEqual(loadProfiles(file), []);
    const profiles = [{ name: 'qwen', engine: 'llama.cpp', bin: 'x', file: 'm.gguf', port: 8080, slots: 1, context: 8192, settings: [] }];
    saveProfiles(file, profiles);
    assert.deepEqual(loadProfiles(file), profiles);
    writeFileSync(file, '{broken');
    assert.deepEqual(loadProfiles(file), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateProfile covers local, api and agent entries and refuses stored secrets', async () => {
  const { validateProfile, kindOf } = await import('../lib/models.js');
  assert.equal(kindOf({ name: 'old' }), 'local', 'profiles saved before kinds existed are local');
  assert.equal(validateProfile({ name: 'q', engine: 'llama.cpp', settings: [] }), null);
  assert.match(validateProfile({ name: 'q', engine: 'nope' }), /unknown engine/);
  assert.equal(validateProfile({ kind: 'api', name: 'ds', provider: 'deepseek', model: 'deepseek-v4-pro', apiKeyEnv: 'DEEPSEEK_API_KEY' }), null);
  assert.match(validateProfile({ kind: 'api', name: 'ds', provider: 'deepseek', model: '' }), /model id/);
  assert.match(validateProfile({ kind: 'api', name: 'x', provider: 'openai-compatible', model: 'm' }), /base URL/);
  assert.match(validateProfile({ kind: 'api', name: 'ds', provider: 'deepseek', model: 'm', apiKey: 'sk-123' }), /do not store secrets/);
  assert.equal(validateProfile({ kind: 'agent', name: 'cc', agent: 'claude-code' }), null);
  assert.match(validateProfile({ kind: 'agent', name: 'g', agent: 'acp' }), /command/);
  assert.match(validateProfile({ kind: 'robot', name: 'r' }), /kind must be/);
});

test('custom engines use their own argument template and health path; vLLM serves under the profile name', () => {
  const c = buildCommand({ engine: 'custom', bin: 'srv', name: 'mine', port: 9000, file: 'm.gguf', args: '--listen {port} --model {file}' })
  assert.deepEqual(c.args, ['--listen', '9000', '--model', 'm.gguf'])
  assert.equal(healthUrl({ engine: 'custom', port: 9000, health: 'ready' }), 'http://127.0.0.1:9000/ready')
  assert.equal(healthUrl({ engine: 'custom', port: 9000, health: 'http://box:1/ok' }), 'http://box:1/ok')
  assert.deepEqual(buildCommand({ engine: 'vllm', name: 'Qwen big', file: 'Qwen', port: 8000 }).args.slice(-2), ['--served-model-name', 'Qwen big'])
})
