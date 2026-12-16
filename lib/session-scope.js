/**
 * Shared Session predicates and display helpers.
 *
 * A main conversation is any Session whose header is not explicitly a subagent
 * and whose delegation depth is zero. Only main conversations get the
 * `dsh_restart` tool; the drain waits for every running Session, subagents
 * included.
 */

/** `session-02a4805a-...` -> `02a4805a`, the same short id DSH prints. */
export function shortSessionId(id) {
  const text = String(id ?? '')
  const match = /^(?:session-)?([0-9a-f]{8})/i.exec(text)
  return match ? match[1].toLowerCase() : text
}

/** Whether a live Session header describes a main (owner-facing) conversation. */
export function isMainSession(header) {
  if (header === null || typeof header !== 'object') return false
  if (header.origin === 'subagent') return false
  const depth = Number(header.delegationDepth ?? 0)
  return !(Number.isFinite(depth) && depth > 0)
}

/** The same predicate for a `sessionController.list()` summary. */
export function isMainSessionSummary(item) {
  if (item === null || typeof item !== 'object') return false
  return item.origin !== 'subagent'
}

/** `12s` / `3m 5s` / `2h 7m` — one duration, one spelling. */
export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(Number(ms) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`
}

/**
 * The display name a `sessionController.list()` row can carry: a subagent's
 * parent-set label first, then the durable title projection, then a top-level
 * title (older hosts and test doubles).
 */
export function sessionTitleOf(item) {
  const identity = item?.projections?.values?.subagent
  const label = identity?.label ?? identity?.identity?.label
  if (typeof label === 'string' && label.trim() !== '') return label.trim()
  const value = item?.projections?.values?.title ?? item?.title
  return typeof value === 'string' ? value.trim() : ''
}
