/**
 * Configuration for the standalone dsh_restart plugin.
 *
 * The bundle has no dependencies. Every option has a safe default so the
 * plugin works immediately after installation; the YAML config only overrides
 * what a deployment needs.
 */
import { resolveDataDir } from './paths.js'

export const DEFAULT_DRAIN_TIMEOUT_MS = 8 * 60 * 60 * 1000
export const DEFAULT_POLL_INTERVAL_MS = 2_000
export const DEFAULT_REPORT_INTERVAL_MS = 2 * 60 * 1000
export const DEFAULT_DELAY_MS = 3_000
export const DEFAULT_INTENT_MAX_AGE_MS = 15 * 60 * 1000
export const DEFAULT_OUTCOME_WAIT_MS = 2 * 60 * 1000

export const SUPERVISORS = ['auto', 'command', 'launchd', 'systemd', 'relaunch']
export const SYSTEMD_SCOPES = ['auto', 'user', 'system']

function plain(value) {
  return String(value ?? '').trim()
}

export function positiveInt(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

/** Like positiveInt, but 0 is a real value (no delay). */
export function nonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback
}

function oneOf(value, allowed, fallback) {
  const text = plain(value).toLowerCase()
  return allowed.includes(text) ? text : fallback
}

/** Resolve the plugin row's config into one normalized object. */
export function resolveConfig(config = {}, env = process.env) {
  const input = config && typeof config === 'object' ? config : {}
  return {
    enabled: input.enabled !== false,
    dataDir: resolveDataDir(input.dataDir, env),
    supervisor: oneOf(input.supervisor, SUPERVISORS, 'auto'),
    restartCommand: plain(input.restartCommand),
    launchdLabel: plain(input.launchdLabel),
    systemdUnit: plain(input.systemdUnit),
    systemdScope: oneOf(input.systemdScope, SYSTEMD_SCOPES, 'auto'),
    drainTimeoutMs: positiveInt(input.drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS),
    pollIntervalMs: positiveInt(input.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
    reportIntervalMs: positiveInt(input.reportIntervalMs, DEFAULT_REPORT_INTERVAL_MS),
    delayMs: nonNegativeInt(input.delayMs, DEFAULT_DELAY_MS),
    intentMaxAgeMs: positiveInt(input.intentMaxAgeMs, DEFAULT_INTENT_MAX_AGE_MS),
    outcomeWaitMs: positiveInt(input.outcomeWaitMs, DEFAULT_OUTCOME_WAIT_MS),
  }
}
