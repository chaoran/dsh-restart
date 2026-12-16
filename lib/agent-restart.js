/**
 * The `dsh_restart` tool.
 *
 * It is registered on each main conversation's own scope, never globally, so
 * subagents, other presets and other processes do not see its schema. The tool
 * forwards to the restart manager, which owns the drain, the intent file and
 * the detached worker.
 */
import { isMainSession, shortSessionId as shortIdOf } from './session-scope.js'

export const AGENT_RESTART_TOOL_NAME = 'dsh_restart'
export const AGENT_RESTART_REASON_MIN = 3
export const AGENT_RESTART_REASON_MAX = 500

function text(value) {
  return String(value ?? '').trim()
}

/** Whether one live Session header belongs to a main conversation. */
export function isRestartToolAgent(header) {
  return isMainSession(header)
}

/**
 * Build the raw tool definition `tools.register()` takes. The registry expects
 * an object-rooted JSON Schema and an `output.render` function.
 *
 * @param {object} options
 * @param {object|null} options.restart the restart manager
 * @param {object} [options.config] resolved plugin config
 * @param {object} [options.log] plugin logger
 * @param {(id:string)=>string} [options.shortSessionId] test seam
 */
export function createAgentRestartTool({
  restart = null,
  config = {},
  log = null,
  shortSessionId = shortIdOf,
} = {}) {
  const short = typeof shortSessionId === 'function' ? shortSessionId : shortIdOf
  return {
    name: AGENT_RESTART_TOOL_NAME,
    description: 'Gracefully restart the DSH service. Call this only when the owner explicitly asks to restart DSH. It waits for every other running conversation in this DSH process, main and subagent alike, then restarts DSH. This conversation is excluded from the wait and will be interrupted. If a restart is already pending, this call joins it and this conversation is notified when the service is back. Do not call it to reload code, fix a bug, or apply your own changes.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Short human-readable reason shown in the restart intent and log (3-500 chars).',
        },
      },
      required: ['reason'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean' },
          pending: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['accepted', 'pending', 'message'],
      },
      render(_args, value) {
        const message = text(value?.message)
        return [{ type: 'text', text: message === '' ? 'Restart request handled.' : message }]
      },
    },
    async execute(args, exec) {
      // A rejected request is a normal answer, not a tool error.
      const reason = text(args?.reason)
      if (reason.length < AGENT_RESTART_REASON_MIN || reason.length > AGENT_RESTART_REASON_MAX) {
        return {
          accepted: false,
          pending: false,
          message: `The restart reason must be ${AGENT_RESTART_REASON_MIN}-${AGENT_RESTART_REASON_MAX} characters (got ${reason.length}).`,
        }
      }
      const sessionId = text(exec?.agent?.id)
      if (!restart || typeof restart.request !== 'function') {
        return { accepted: false, pending: false, message: 'The restart manager is not running.' }
      }
      const from = `agent:${short(sessionId)}`
      const header = exec?.agent?.session?.header
      const requestedBy = sessionId === '' ? null : {
        sessionId,
        cwd: text(header?.cwd),
        agentPreset: text(header?.agentPreset),
        from,
      }
      let result
      try {
        result = restart.request({
          reason,
          from,
          excludeSessionIds: sessionId === '' ? [] : [sessionId],
          delayMs: config?.delayMs,
          requestedBy,
        })
      } catch (error) {
        log?.warn?.(`${AGENT_RESTART_TOOL_NAME}: restart request failed: ${error?.message ?? error}`)
        return { accepted: false, pending: false, message: `The restart request failed: ${error?.message ?? error}` }
      }
      if (result?.ok !== true) {
        if (result?.reason === 'in-progress') {
          return { accepted: false, pending: true, message: 'A restart is already waiting; no new one was started.' }
        }
        return { accepted: false, pending: false, message: `The restart was not scheduled: ${result?.reason ?? 'unknown'}` }
      }
      if (result.joined === true) {
        // The kill is imminent, so end the turn instead of queueing more work.
        exec?.concludeTurn?.()
        return {
          accepted: true,
          pending: true,
          message: 'A restart was already pending; this conversation joined it, is excluded from the wait, and will be notified after the restart.',
        }
      }
      exec?.concludeTurn?.()
      return {
        accepted: true,
        pending: true,
        message: 'Graceful restart scheduled. This conversation is excluded from the drain; the restart runs after every other conversation goes idle.',
      }
    },
  }
}
