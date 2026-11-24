// Every call Terrarium makes into dsh goes through here (SPEC §2.1, §3.2). dsh is pre-stable: when an
// upgrade changes a name or shape, this is the one file to fix. Each feature probes for what it needs
// and turns itself off with a notice instead of crashing.

/** The dsh build Terrarium is pinned to and tested against (package.json peerDependencies match). */
export const DSH_VERSION = '0.2.2-rc.3'

/** Services the office uses, and what turns off without each. */
export const SERVICES = {
  sessionController: 'staff sessions (native agents)',
  settings: 'Models entries as dsh providers',
  agents: 'running prompts outside the user\'s turn',
  tokenMeter: 'token estimates for native agents',
  permissionPresets: 'per-role permission presets',
}

/** Which services this profile offers: { name: boolean }. */
export function probe(ctx) {
  return Object.fromEntries(Object.keys(SERVICES).map((name) => {
    try { return [name, Boolean(ctx.get?.(name))] } catch { return [name, false] }
  }))
}

export const service = (ctx, name) => { try { return ctx.get?.(name) ?? null } catch { return null } }

/** dsh's defineTool, or a pass-through when the tools package is missing (tests, older builds). */
export async function loadDefineTool() {
  const mod = await import('@deepseek-ai/dsh-tools').catch(() => null)
  return mod?.defineTool ?? ((t) => t)
}

/** Register a tool with dsh's tool registry. */
export const registerTool = (ctx, def) => ctx.tools.register(def)

/**
 * Listen to every native tool call before it runs (dsh `tools/pre-execute`, a waterfall).
 * fn(exec) returns a deny reason or null. Returns false when this dsh build has no such event.
 */
export function onPreExecute(ctx, fn) {
  if (typeof ctx.on !== 'function') return false
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const reason = await fn({ name: exec.name, args: exec.arguments, sessionId: exec.agent?.session?.id ?? exec.agent?.sessionId })
    return reason ? { kind: 'deny', reason } : next()
  }))
  return true
}

/** Replace llm-pi-ai provider entries (the same settings dsh's own Models page writes). */
export const mutateProviders = (settings, ops) => settings.mutate('llm-pi-ai', ops)

/** Add MCP servers to dsh's MCP manager (entry id "mcp"), keeping the ones already configured. */
export const mutateMcp = (settings, ops) => settings.mutate('mcp', ops)

/** Run fn once dsh's session controller exists (the office still works without it). */
export const withSessions = (ctx, fn) => ctx.inject(['sessionController'], fn)

/**
 * The session-controller calls the runner makes, in one place. Today they map 1:1; when dsh renames or
 * reshapes one, adapt it here and the runner stays as it is.
 */
export function sessionApi(controller, defaults = null) {
  // dsh's selectModel also saves the pick as the user's default model. Terrarium picks per staff member,
  // so each pick is followed by saving the user's previous default again (dsh commits saves in order);
  // picks run one at a time so a pair never interleaves with another.
  let chain = Promise.resolve()
  const selectModel = (req) => {
    const run = chain.then(async () => {
      const before = defaults?.currentSelection ? defaults.currentSelection() : null
      try { return await controller.selectModel(req) } finally {
        if (before && defaults.saveSelection) await defaults.saveSelection(before).catch(() => {})
      }
    })
    chain = run.catch(() => {})
    return run
  }
  return {
    create: (req) => controller.create(req),
    rename: (req) => controller.rename(req),
    selectModel,
    prompt: (req, signal) => controller.prompt(req, signal),
    resolveAgent: (sessionId) => controller.resolveAgent(sessionId),
    cancel: controller.cancel ? (req) => controller.cancel(req) : undefined,
    modelCatalog: () => controller.modelCatalog(),
  }
}

/** Path of Terrarium's route on dsh's /api bridge. */
export const BRIDGE_PATH = '/api/terrarium'

/**
 * Put Terrarium's API on dsh's own authenticated /api bridge (`connection.registerFetchRoute`): the desktop
 * app reaches it over its IPC carrier and the dsh web client over HTTP with dsh's session cookie; dsh
 * answers 403 to anyone but the owner. handle(envelope) → { status, body }. Returns false without the service.
 */
export function registerBridge(ctx, handle) {
  const mount = (c, connection) => connection.registerFetchRoute(c, {
    path: BRIDGE_PATH, methods: ['POST'], requestBody: 'buffered',
    fetch: async (request) => {
      let envelope
      try { envelope = await request.json() } catch { return new Response(JSON.stringify({ error: 'invalid JSON' }), { status: 400, headers: { 'content-type': 'application/json' } }) }
      const { status, body } = await handle(envelope)
      return new Response(body === null || body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
    },
  })
  // the route lives as long as the connection service (cordis re-mounts it when dsh restarts the service)
  if (typeof ctx.inject === 'function') { ctx.inject(['connection'], (c) => { if (c.connection?.registerFetchRoute) mount(c, c.connection) }); return true }
  const connection = service(ctx, 'connection')
  if (!connection?.registerFetchRoute) return false
  mount(ctx, connection)
  return true
}

/**
 * Give a session its role's permission mode (SPEC §9). dsh ships presets for workspace-write and
 * danger-full-access but none for read-only, so a mode without a preset sets the session's sandbox
 * mode directly (dsh-sandbox-policy), as the preset service itself does.
 */
export async function applyPermission(presets, session, mode, loadSandbox = () => import('@deepseek-ai/dsh-sandbox-policy')) {
  if (presets?.names?.includes?.(mode)) return presets.set(session, mode)
  const { setSandboxMode } = await loadSandbox()
  setSandboxMode(session, mode)
}
