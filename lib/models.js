// Local model profiles: engine presets, settings → argv, engine process, health.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const ENGINES = {
  'llama.cpp': { args: ['--host', '127.0.0.1', '--port', '{port}', '-m', '{file}'], health: '/health' },
  // the served name is the profile name, so the dsh model id matches what staff are assigned
  vllm: { cmd: 'vllm', args: ['serve', '{file}', '--host', '127.0.0.1', '--port', '{port}', '--served-model-name', '{name}'], health: '/v1/models' },
  // ollama takes its address from OLLAMA_HOST (set by startEngine) and serves the model by its tag
  ollama: { cmd: 'ollama', args: ['serve'], health: '/api/tags', shared: true, defaultPort: 11434 },
  strata: { args: ['--host', '127.0.0.1', '--port', '{port}', '-m', '{file}'], health: '/health' },
  // custom: the profile's own argument template ({port}, {file}, {name}) and health path or URL
  custom: { args: [], health: '/health' },
};

function engineOf(name) {
  const e = ENGINES[name];
  if (!e) throw new Error(`unknown engine: ${name}`);
  return e;
}

// 'X' or 'Y' as a whole token, or as the part after '=' ('k=X'). Case-sensitive.
function tokenSlot(tok) {
  const tail = tok.slice(tok.lastIndexOf('=') + 1);
  return tail === 'X' || tail === 'Y' ? tail : null;
}

const tokens = flag => String(flag ?? '').trim().split(/\s+/).filter(Boolean);

export function placeholders(flag) {
  const found = new Set(tokens(flag).map(tokenSlot).filter(Boolean));
  return ['X', 'Y'].filter(p => found.has(p));
}

export function validateSetting(s) {
  if (!String(s?.name ?? '').trim()) return 'name is required';
  if (!String(s?.flag ?? '').trim()) return 'flag is required';
  if (s.type !== 'toggle' && s.type !== 'variable') return 'type must be toggle or variable';
  if (s.type === 'toggle') return null;
  const ph = placeholders(s.flag);
  if (!ph.length) return 'a variable setting needs X or Y in its flag';
  const missing = ph.filter(p => !String(s.values?.[p] ?? '').trim());
  return missing.length ? `value for ${missing.join(' and ')} is required` : null;
}

// The three kinds of "brain" on the Models page (SPEC §7.2). Old profiles without `kind` are local.
export const KINDS = ['local', 'api', 'agent'];
export const PROVIDERS = ['deepseek', 'anthropic', 'openai', 'gemini', 'openrouter', 'openai-compatible'];
export const AGENTS = ['claude-code', 'codex', 'acp'];
export const kindOf = p => p?.kind ?? 'local';
// Only key/token-looking names can be written from the UI, so it can never clobber PATH or similar.
export const KEY_ENV = /^[A-Za-z_][A-Za-z0-9_]{0,62}_(KEY|TOKEN)$/;

// Error string or null. API keys are never stored here: only the name of the env var holding one.
export function validateProfile(p) {
  if (!String(p?.name ?? '').trim()) return 'name is required';
  const kind = kindOf(p);
  if (!KINDS.includes(kind)) return `kind must be one of ${KINDS.join(', ')}`;
  if (Object.keys(p).some(k => /^(api_?key|key|secret|token|password)$/i.test(k))) return 'do not store secrets here; set apiKeyEnv to the name of an environment variable instead';
  if (kind === 'local') {
    if (!ENGINES[p.engine ?? 'llama.cpp']) return `unknown engine ${p.engine}`;
    for (const s of p.settings ?? []) {
      const err = validateSetting(s);
      if (err) return `setting ${s?.name || '?'}: ${err}`;
    }
  } else if (kind === 'api') {
    if (!PROVIDERS.includes(p.provider)) return `provider must be one of ${PROVIDERS.join(', ')}`;
    if (!String(p.model ?? '').trim()) return 'model id is required';
    if (p.provider === 'openai-compatible' && !/^https?:\/\//.test(p.baseURL ?? '')) return 'base URL (http or https) is required';
    if (p.apiKeyEnv && !KEY_ENV.test(p.apiKeyEnv)) return 'the key variable name must end in _KEY or _TOKEN, e.g. DEEPSEEK_API_KEY';
  } else {
    if (!AGENTS.includes(p.agent)) return `agent must be one of ${AGENTS.join(', ')}`;
    if (p.agent === 'acp' && !String(p.command ?? '').trim()) return 'an ACP agent needs its command, e.g. grok agent stdio';
  }
  return null;
}

// Argv pieces for one setting. Variable settings get X/Y replaced; toggles are passed as written.
export function settingArgs(s) {
  if (!s?.enabled) return [];
  const variable = s.type === 'variable';
  return tokens(s.flag).map(tok => {
    const ph = variable ? tokenSlot(tok) : null;
    if (!ph) return tok;
    return tok.slice(0, tok.lastIndexOf('=') + 1) + String(s.values?.[ph] ?? '');
  });
}

// Argv form only; never a shell string.
export function buildCommand(profile) {
  const eng = engineOf(profile.engine);
  const cmd = profile.bin || eng.cmd;
  if (!cmd) throw new Error(`${profile.engine} needs an engine binary`);
  const fill = a => a.replaceAll('{port}', String(profile.port ?? '')).replaceAll('{file}', String(profile.file ?? '')).replaceAll('{name}', String(profile.name ?? ''));
  const base = profile.engine === 'custom' && profile.args ? tokens(profile.args) : eng.args;
  const filled = base.map(fill);
  const i = filled.indexOf('--served-model-name');
  if (i >= 0 && !filled[i + 1]) filled.splice(i, 2); // unnamed profile: vLLM uses the model path
  return { cmd, args: [...filled, ...(profile.settings ?? []).flatMap(settingArgs)] };
}

export function healthUrl(profile) {
  const custom = profile.engine === 'custom' && String(profile.health ?? '').trim();
  if (custom && /^https?:\/\//.test(custom)) return custom;
  return `http://127.0.0.1:${profile.port}${custom ? (custom.startsWith('/') ? custom : '/' + custom) : engineOf(profile.engine).health}`;
}

export function loadProfiles(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function saveProfiles(file, profiles) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(profiles, null, 2) + '\n');
}

export function startEngine(profile, { spawn = nodeSpawn } = {}) {
  const { cmd, args } = buildCommand(profile);
  const env = profile.engine === 'ollama' ? { ...process.env, OLLAMA_HOST: `127.0.0.1:${profile.port}` } : process.env;
  const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true, env });
  // A missing binary emits 'error' on the child; swallow it so the host doesn't crash. checkHealth reports it as down.
  child.on('error', () => {});
  let pull = null;
  // ollama serves tags it has; pull the profile's tag once the server is up (a no-op when already pulled)
  const pullTimer = profile.engine === 'ollama' && profile.file ? setTimeout(() => {
    pull = spawn(cmd, ['pull', String(profile.file)], { stdio: 'ignore', windowsHide: true, env });
    pull.on('error', () => {});
  }, 3000) : null;
  pullTimer?.unref?.();
  return { pid: child.pid, stop: () => { clearTimeout(pullTimer); pull?.kill(); child.kill(); } };
}

export async function checkHealth(profile, { fetch = globalThis.fetch, timeoutMs = 2000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl(profile), { signal: ac.signal });
    return res?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
