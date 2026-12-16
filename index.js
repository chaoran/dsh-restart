/**
 * Standalone dsh_restart bundle for DeepSeek Harness.
 *
 * The bundle installs one tool (`dsh_restart`) on each main conversation's own
 * scope and a host restart manager. It has no Feishu, network, or third-party
 * dependency. When the machine has launchd or systemd, the worker uses it;
 * otherwise it restarts by relaunching the same Node process.
 */
import { createAgentRestartTool, isRestartToolAgent } from './lib/agent-restart.js'
import { resolveConfig } from './lib/config.js'
import { createRestartManager } from './lib/restart.js'
import { shortSessionId } from './lib/session-scope.js'

export const name = 'dsh-restart'
// sessionController.list() filters through remoteAccess.allows() read from the
// caller's Context, so both services must be injected.
export const inject = ['sessionController', 'remoteAccess']

function makeLog() {
  const emit = (level, message) => {
    const line = String(message)
    const consoleMethod = level === 'warn' ? console.warn : (level === 'error' ? console.error : console.log)
    consoleMethod(`[dsh-restart] ${line}`)
  }
  const log = (message) => emit('info', message)
  log.info = (message) => emit('info', message)
  log.warn = (message) => emit('warn', message)
  log.error = (message) => emit('error', message)
  return log
}

/**
 * Install `dsh_restart` on live and future main conversations. Subagents never
 * get the tool. Returns a disposer for plugin unload.
 */
export function installAgentRestartTools({ ctx, manager, config, log }) {
  const toolFibers = new Map()
  const seriesResets = new Map()
  const eventDisposers = []
  const definition = createAgentRestartTool({
    restart: manager,
    config,
    log,
    shortSessionId,
  })

  const watch = (event, listener) => {
    try {
      const dispose = ctx.on?.(event, listener)
      if (typeof dispose === 'function') eventDisposers.push(dispose)
    } catch (error) {
      log.warn(`could not listen on ${event}: ${error?.message ?? error}`)
    }
  }

  function installAgentSeriesReset(agent) {
    if (seriesResets.has(agent)) return
    if (typeof agent?.ctx?.on !== 'function') return
    let pending = true
    try {
      const dispose = agent.ctx.on('agent/pre-step', async (_payload, next) => {
        const decision = await next()
        if (!pending || decision?.kind !== 'enter') return decision
        pending = false
        seriesResets.delete(agent)
        log.info(`starting a new request series for ${shortSessionId(agent?.id)}`)
        return { ...decision, startsRequestSeries: true }
      })
      seriesResets.set(agent, dispose)
    } catch (error) {
      log.warn(`series reset install failed for ${shortSessionId(agent?.id)}: ${error?.message ?? error}`)
    }
  }

  function installAgentRestartTool(agent, { resetSeries = false } = {}) {
    if (agent === null || typeof agent !== 'object') return false
    if (toolFibers.has(agent)) return false
    if (!isRestartToolAgent(agent.session?.header)) return false
    const id = shortSessionId(agent?.id)
    if (typeof agent.ctx?.inject !== 'function') {
      log.warn(`dsh_restart not installed for ${id}: the agent has no scoped context`)
      return false
    }
    try {
      const fiber = agent.ctx.inject(['tools'], (scope) => {
        try {
          const dispose = scope.tools.register(definition)
          log.info(`dsh_restart available to main conversation ${id}`)
          return () => dispose()
        } catch (error) {
          toolFibers.delete(agent)
          log.warn(`dsh_restart registration failed for ${id}: ${error?.message ?? error}`)
          return undefined
        }
      })
      toolFibers.set(agent, fiber)
      Promise.resolve(fiber).catch((error) => {
        if (toolFibers.get(agent) === fiber) toolFibers.delete(agent)
        log.warn(`dsh_restart scope failed for ${id}: ${error?.message ?? error}`)
      })
      if (resetSeries) installAgentSeriesReset(agent)
      return true
    } catch (error) {
      toolFibers.delete(agent)
      log.warn(`dsh_restart install failed for ${id}: ${error?.message ?? error}`)
      return false
    }
  }

  function disposeAgentRestartTool(agent) {
    const reset = seriesResets.get(agent)
    if (reset !== undefined) {
      seriesResets.delete(agent)
      try { reset?.() } catch { /* best effort */ }
    }
    const fiber = toolFibers.get(agent)
    if (fiber === undefined) return
    toolFibers.delete(agent)
    try {
      void Promise.resolve(fiber.dispose?.()).catch((error) => {
        log.warn(`dsh_restart disposal failed for ${shortSessionId(agent?.id)}: ${error?.message ?? error}`)
      })
    } catch (error) {
      log.warn(`dsh_restart disposal failed for ${shortSessionId(agent?.id)}: ${error?.message ?? error}`)
    }
  }

  // agent/created listeners are awaited by the Agent loop. Registering is
  // synchronous; when the agent already has a tools service, wait for the fiber
  // so the tool is available to turn one.
  watch('agent/created', async ({ agent }) => {
    if (!installAgentRestartTool(agent)) return
    if (agent?.ctx?.get?.('tools') === undefined) return
    try {
      await toolFibers.get(agent)
    } catch {
      // installAgentRestartTool already logged the scope failure.
    }
  })
  watch('agent/disposed', ({ agent }) => {
    disposeAgentRestartTool(agent)
  })

  let agents = null
  try {
    agents = ctx.get?.('agents') ?? null
  } catch (error) {
    log.warn(`could not read the agent registry: ${error?.message ?? error}`)
  }
  for (const agent of agents?.list?.() ?? []) {
    installAgentRestartTool(agent, { resetSeries: true })
  }

  return () => {
    for (const agent of [...toolFibers.keys()]) disposeAgentRestartTool(agent)
    for (const agent of [...seriesResets.keys()]) disposeAgentRestartTool(agent)
    for (const dispose of eventDisposers.splice(0)) {
      try { dispose() } catch { /* best effort */ }
    }
  }
}

/** The plugin entry. Failures are isolated and never fatal to DSH. */
export function apply(ctx, config = {}) {
  // A canary imports and applies entry points with a fake context; stay inert.
  if (config && config.canary === true) return

  let resolved
  try {
    resolved = resolveConfig(config)
  } catch (error) {
    console.error(`[dsh-restart] config failed: ${error?.message ?? error}`)
    return
  }
  if (resolved.enabled === false) return

  const log = makeLog()
  const signal = new AbortController()
  let manager = null
  let disposeTools = null
  try {
    manager = createRestartManager({
      ctx,
      config: resolved,
      dataDir: resolved.dataDir,
      log,
      signal: signal.signal,
    })
    disposeTools = installAgentRestartTools({ ctx, manager, config: resolved, log })
    ctx.effect(() => () => {
      try { disposeTools?.() } catch { /* best effort */ }
      try { manager?.dispose() } catch { /* best effort */ }
      signal.abort()
    })
    void manager.announceAfterStart().catch((error) => {
      log.warn(`restart after-start announcement failed: ${error?.message ?? error}`)
    })
    log.info(`ready (data=${resolved.dataDir}, supervisor=${resolved.supervisor})`)
  } catch (error) {
    log.error(`failed to start: ${error?.stack || error}`)
    try { disposeTools?.() } catch { /* best effort */ }
    try { manager?.dispose() } catch { /* best effort */ }
    signal.abort()
  }
}

export { createRestartManager } from './lib/restart.js'
export { createAgentRestartTool, isRestartToolAgent } from './lib/agent-restart.js'
