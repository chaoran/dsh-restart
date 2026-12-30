/**
 * Graceful restart manager for the standalone dsh_restart plugin.
 *
 * A request drains every other running DSH conversation, writes a small intent
 * and restart plan, and hands execution to a detached worker. The next process
 * prompts the conversation that asked for the restart once the service is
 * back. There is no push channel and no network dependency: all state lives in
 * the plugin's data directory.
 */
import { execFileSync, spawn } from 'node:child_process'
import { realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatDuration, sessionTitleOf, shortSessionId } from './session-scope.js'
import { nonNegativeInt } from './config.js'
import { readJsonState, writeJsonAtomic } from './paths.js'

export const RESTART_INTENT_FILE = 'restart-intent.json'
export const RESTART_PLAN_FILE = 'restart-plan.json'
export const RESTART_OUTCOME_FILE = 'restart-outcome.json'

function plain(value) {
  return String(value ?? '').trim()
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeSessionIds(value) {
  if (!Array.isArray(value)) return []
  const unique = new Set()
  for (const entry of value) {
    const id = plain(entry)
    if (id !== '') unique.add(id)
  }
  return [...unique]
}

/**
 * Running conversations still active, newest activity first: main and subagent
 * alike. Only the job's own initiators are exempt, matched by exact session id.
 */
export function runningSessions(items, { excludeSessionIds = [] } = {}) {
  if (!Array.isArray(items)) return []
  const excluded = new Set(normalizeSessionIds(excludeSessionIds))
  const rows = []
  for (const item of items) {
    if (!item || item.running !== true) continue
    const sessionId = String(item.sessionId ?? '')
    if (sessionId === '') continue
    if (excluded.has(sessionId)) continue
    rows.push({
      sessionId,
      title: sessionTitleOf(item),
      cwd: plain(item.cwd),
      origin: item.origin ?? '',
      parentSessionId: item.parentSessionId ?? '',
      waitingQuestion: item.waitingQuestion === true,
      updatedAt: Number(item.updatedAt) || 0,
    })
  }
  return rows.sort((left, right) => right.updatedAt - left.updatedAt)
}

/** One line per waiting conversation for the log file. */
export function describeWaitingSessions(rows) {
  return rows.map((row) => {
    const id = shortSessionId(row.sessionId)
    const kind = row.origin === 'subagent' ? '[subagent] ' : ''
    const title = row.title || '(untitled)'
    const parts = [row.cwd].filter(Boolean)
    if (row.parentSessionId) parts.push(`parent ${shortSessionId(row.parentSessionId)}`)
    if (row.waitingQuestion) parts.push('waiting on a question')
    return `${kind}${id} · ${title}${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`
  })
}

function requestedByOf(value, from) {
  if (value === null || typeof value !== 'object') return null
  const sessionId = plain(value.sessionId)
  if (sessionId === '') return null
  return {
    sessionId,
    cwd: plain(value.cwd),
    agentPreset: plain(value.agentPreset),
    from: plain(value.from) || plain(from),
  }
}

function requestedByList(value, from) {
  const entries = Array.isArray(value) ? value : (value === null || value === undefined ? [] : [value])
  const unique = new Set()
  const rows = []
  for (const entry of entries) {
    const row = requestedByOf(entry, from)
    if (row === null || unique.has(row.sessionId)) continue
    unique.add(row.sessionId)
    rows.push(row)
  }
  return rows
}

function intentInitiators(value) {
  return requestedByList(value, '').map((row) => ({ ...row, notifiedAt: 0 }))
}

/** Read a v2 array (or the older v1 object) from restart-intent.json. */
function readIntentInitiators(intent) {
  const raw = intent?.requestedBy
  const entries = Array.isArray(raw) ? raw : (raw === null || typeof raw !== 'object' ? [] : [raw])
  const legacy = !Array.isArray(raw)
  const legacyNotifiedAt = legacy ? Number(intent?.initiatorNotifiedAt ?? 0) : 0
  const unique = new Set()
  const rows = []
  for (const value of entries) {
    const row = requestedByOf(value, '')
    if (row === null || unique.has(row.sessionId)) continue
    unique.add(row.sessionId)
    const notifiedAt = Number(value?.notifiedAt)
    const notified = Number.isFinite(notifiedAt) && notifiedAt > 0
      ? notifiedAt
      : (legacy && legacyNotifiedAt > 0 ? legacyNotifiedAt : 0)
    rows.push({ ...row, notifiedAt: notified })
  }
  return rows
}

function intentOf(job, at) {
  const excludeSessionIds = normalizeSessionIds(job.excludeSessionIds)
  return {
    version: 2,
    id: job.id,
    at,
    pid: process.pid,
    reason: job.reason,
    drained: job.drained === true,
    drainWaitedMs: job.drainWaitedMs ?? 0,
    from: job.from ?? 'agent',
    ...(excludeSessionIds.length > 0 ? { excludeSessionIds } : {}),
    requestedBy: intentInitiators(job.requestedBy),
    announcedAt: 0,
  }
}

function planOf(config, job, delayMs, logFile) {
  // The full environment is captured: when no service manager owns the process
  // the relaunch fallback needs DSH's own keychain and credential environment,
  // and these workers no longer run under a manager, so it is not inherited
  // from one. The file is written 0600 and lives outside the workspace.
  return {
    version: 2,
    id: job.id,
    createdAt: Date.now(),
    delayMs,
    supervisor: config.supervisor,
    restartCommand: config.restartCommand,
    launchdLabel: config.launchdLabel,
    systemdUnit: config.systemdUnit,
    systemdScope: config.systemdScope,
    oldPid: process.pid,
    logFile,
    env: { ...process.env },
    relaunch: {
      execPath: process.execPath,
      argv: process.argv.slice(1),
      cwd: process.cwd(),
    },
  }
}

function failureMessage(detail) {
  return [
    '[System] DSH restart was not performed.',
    detail,
  ].join('\n')
}

function abortedMessage(result) {
  if (result.reason !== 'timeout') {
    return `[System] DSH restart was cancelled (${result.reason ?? 'unknown reason'}). No conversation was killed.`
  }
  if (result.rows === null) {
    return [
      '[System] DSH restart was cancelled.',
      `Waited ${formatDuration(result.waitedMs)} but could not read the session list, so no conversations were killed.`,
      'Ask me to restart again after checking the service.',
    ].join('\n')
  }
  return [
    '[System] DSH restart was cancelled.',
    `Waited ${formatDuration(result.waitedMs)} for ${result.rows.length} running conversation(s), then gave up without killing anything.`,
    'Ask me to restart again once they finish.',
  ].join('\n')
}

/** The launchd job label used for the one-shot restart worker. */
export function restartWorkerLabel(planId) {
  return `dsh-restart-${planId}`.replace(/[^A-Za-z0-9_.-]/g, '-')
}

/**
 * The `launchctl submit` arguments for the one-shot worker.
 *
 * The worker runs through `process.execPath`, which for a packaged DSH is the
 * Electron app binary. launchctl does not inherit our environment, so without
 * ELECTRON_RUN_AS_NODE=1 Electron starts as a GUI app and exits before running
 * the worker script, leaving the restart silently undone. `/usr/bin/env` sets
 * the flag for the submitted process only.
 */
export function launchdSubmitArgs({
  label, logFile, execPath, electron = true, workerFile, dataDir, planFile,
}) {
  // Do not condition this on the caller's ELECTRON_RUN_AS_NODE: a Desktop host
  // has it set, but launchctl submit does not inherit it. Any Electron binary
  // must be given the flag explicitly in the submitted command.
  const command = electron
    ? ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', execPath]
    : [execPath]
  return [
    'submit',
    '-l', label,
    '-o', logFile,
    '-e', logFile,
    '--',
    ...command,
    workerFile,
    dataDir,
    planFile,
    label,
  ]
}

/**
 * The default worker launcher. On macOS the worker becomes a one-shot launchd
 * job so it survives `launchctl kickstart -k`; elsewhere it is a detached
 * process in a new session.
 */
export function launchRestartWorker({ dataDir, planFile, plan, workerFile, log }) {
  if (process.platform === 'darwin') {
    const label = restartWorkerLabel(plan.id)
    const args = launchdSubmitArgs({
      label,
      logFile: plan.logFile,
      execPath: process.execPath,
      electron: Boolean(process.versions?.electron),
      workerFile,
      dataDir,
      planFile,
    })
    try {
      execFileSync('launchctl', args, { timeout: 5_000, stdio: 'ignore' })
      return { via: 'launchd', label }
    } catch (error) {
      log.warn(
        `launchctl submit failed (${error?.message ?? error}); using a detached worker`,
      )
    }
  }
  const child = spawn(
    process.execPath,
    [workerFile, dataDir, planFile],
    { detached: true, stdio: 'ignore', env: process.env },
  )
  child.unref()
  return { via: 'detached', pid: child.pid }
}

export function createRestartManager({
  ctx,
  config,
  dataDir,
  log,
  signal,
  startWorker = launchRestartWorker,
} = {}) {
  const workspace = dataDir || config?.dataDir
  const intentFile = join(workspace, RESTART_INTENT_FILE)
  const planFile = join(workspace, RESTART_PLAN_FILE)
  const outcomeFile = join(workspace, RESTART_OUTCOME_FILE)
  const workerFile = fileURLToPath(new URL('./restart-worker.mjs', import.meta.url))
  // When the package is installed through a pnpm link, the module URL can
  // name a virtual-store path whose sibling files are links; the worker is
  // started from its real location so it resolves its own dependencies.
  let workerPath = workerFile
  try {
    workerPath = realpathSync(workerFile)
  } catch {
    workerPath = workerFile
  }
  const abort = new AbortController()
  const abortSignal = signal ?? abort.signal
  let pending = null
  let stopped = false
  const timers = new Set()

  async function sessionRows() {
    try {
      const value = await ctx.sessionController.list({}, abortSignal)
      return Array.isArray(value) ? value : (Array.isArray(value?.items) ? value.items : [])
    } catch (error) {
      if (!abortSignal.aborted) {
        log.warn(`restart: session list failed: ${error?.message ?? error}`)
      }
      return null
    }
  }

  async function notifyInitiators(records, text, tag, jobId) {
    const list = Array.isArray(records) ? records : []
    for (const [index, initiator] of list.entries()) {
      try {
        await ctx.sessionController.prompt({
          requestId: `dsh-restart-${tag}-${jobId}-${shortSessionId(initiator.sessionId)}-${Date.now()}-${index}`,
          sessionId: initiator.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, new AbortController().signal)
      } catch (error) {
        log.warn(
          `restart ${jobId}: could not prompt ${shortSessionId(initiator.sessionId)}: `
            + `${error?.message ?? error}`,
        )
      }
    }
  }

  async function notifyFailure(job, detail, tag = 'failed') {
    if (!job || typeof job !== 'object') return
    log.warn(`restart ${job.id ?? '?'}: ${detail}`)
    await notifyInitiators(job.requestedBy, failureMessage(detail), tag, job.id ?? 'restart')
  }

  function removeIfOwned(file, jobId) {
    const current = readJsonState(file, null)
    if (current && String(current.id ?? '') === String(jobId ?? '')) {
      try { rmSync(file, { force: true }) } catch { /* best effort */ }
    }
  }

  async function drain(job) {
    const startedAt = Date.now()
    const reportMs = Number(config.reportIntervalMs) || 120_000
    let nextReport = startedAt + reportMs
    for (;;) {
      if (stopped || abortSignal.aborted) {
        return { proceed: false, rows: null, waitedMs: Date.now() - startedAt, reason: 'stopped' }
      }
      if (pending !== job) {
        return { proceed: false, rows: null, waitedMs: Date.now() - startedAt, reason: 'superseded' }
      }
      const items = await sessionRows()
      const rows = items === null
        ? null
        : runningSessions(items, { excludeSessionIds: job.excludeSessionIds })
      if (rows !== null && rows.length === 0) {
        return { proceed: true, rows: [], waitedMs: Date.now() - startedAt }
      }
      const elapsed = Date.now() - startedAt
      const timeoutMs = Number(config.drainTimeoutMs) || 0
      if (timeoutMs > 0 && elapsed >= timeoutMs) {
        return { proceed: false, rows, waitedMs: elapsed, reason: 'timeout' }
      }
      if (Date.now() >= nextReport) {
        nextReport = Date.now() + reportMs
        log.info(
          `restart: still waiting for ${rows?.length ?? 'unknown'} session(s): `
            + (rows === null ? '(list unavailable)' : describeWaitingSessions(rows).join(' | ')),
        )
      }
      await sleep(Number(config.pollIntervalMs) || 2_000)
    }
  }

  function watchOutcome(job) {
    const deadline = Date.now() + (Number(config.outcomeWaitMs) || 120_000)
    const tick = async () => {
      if (stopped || pending !== job) return
      const outcome = readJsonState(outcomeFile, null)
      if (outcome && String(outcome.id ?? '') === job.id && outcome.ok === false) {
        pending = null
        const detail = `The restart command failed: ${outcome.error ?? 'unknown error'}`
        removeIfOwned(intentFile, job.id)
        removeIfOwned(planFile, job.id)
        await notifyFailure(job, detail)
        return
      }
      if (Date.now() >= deadline) return
      const timer = setTimeout(() => {
        timers.delete(timer)
        void tick()
      }, 1_000)
      timer.unref?.()
      timers.add(timer)
    }
    const timer = setTimeout(() => {
      timers.delete(timer)
      void tick()
    }, 1_000)
    timer.unref?.()
    timers.add(timer)
  }

  function refreshIntentAfterJoin(job) {
    try {
      const current = readJsonState(intentFile, null)
      if (!current || typeof current !== 'object' || String(current.id ?? '') !== job.id) return
      const excludeSessionIds = normalizeSessionIds(job.excludeSessionIds)
      const next = {
        ...current,
        drained: job.drained === true,
        drainWaitedMs: job.drainWaitedMs ?? 0,
        requestedBy: intentInitiators(job.requestedBy),
      }
      if (excludeSessionIds.length > 0) next.excludeSessionIds = excludeSessionIds
      else delete next.excludeSessionIds
      writeJsonAtomic(intentFile, next, { mode: 0o600 })
    } catch (error) {
      log.warn(`restart ${job.id}: could not refresh the intent after a join: ${error?.message ?? error}`)
    }
  }

  async function run(job) {
    const result = await drain(job)
    if (pending !== job) return
    if (!result.proceed) {
      pending = null
      if (result.reason === 'timeout') {
        log.warn(`restart ${job.id} aborted: ${result.rows?.length ?? 'unknown'} session(s) still running`)
        await notifyInitiators(job.requestedBy, abortedMessage(result), 'aborted', job.id)
      }
      return
    }
    job.drained = true
    job.drainWaitedMs = result.waitedMs

    const at = Date.now()
    const delayMs = nonNegativeInt(job.delayMs, nonNegativeInt(config.delayMs, 3_000))
    const intent = intentOf(job, at)
    const plan = planOf(config, job, delayMs, join(workspace, 'restart.log'))
    try {
      writeJsonAtomic(intentFile, intent, { mode: 0o600 })
      writeJsonAtomic(planFile, plan, { mode: 0o600 })
      rmSync(outcomeFile, { force: true })
    } catch (error) {
      pending = null
      removeIfOwned(intentFile, job.id)
      removeIfOwned(planFile, job.id)
      const detail = `Could not write the restart state: ${error?.message ?? error}`
      await notifyFailure(job, detail)
      return
    }

    let scheduled
    try {
      scheduled = await startWorker({
        dataDir: workspace,
        planFile,
        plan,
        workerFile: workerPath,
        log,
      })
      log.info(
        `restart ${job.id} scheduled via ${scheduled?.via ?? 'worker'} `
          + `(drained=${job.drained === true}, waited=${job.drainWaitedMs ?? 0}ms, delay=${delayMs}ms)`,
      )
    } catch (error) {
      pending = null
      removeIfOwned(intentFile, job.id)
      removeIfOwned(planFile, job.id)
      const detail = `Could not start the restart worker: ${error?.message ?? error}`
      try {
        writeJsonAtomic(
          outcomeFile,
          { id: job.id, at: Date.now(), ok: false, error: detail },
          { mode: 0o600 },
        )
      } catch {
        // best effort
      }
      await notifyFailure(job, detail)
      return
    }
    watchOutcome(job)
  }

  /**
   * Request a graceful restart. Returns immediately; the drain and restart
   * happen in the background. A conversation that asks while a restart is
   * pending joins that restart instead of starting another.
   */
  function request({
    reason = '',
    from = 'agent',
    excludeSessionIds = [],
    delayMs = null,
    requestedBy = null,
  } = {}) {
    if (stopped) return { ok: false, reason: 'stopped' }
    if (pending) {
      const joinedIds = normalizeSessionIds(excludeSessionIds)
      const joiner = requestedByOf(requestedBy, from)
      if (joinedIds.length > 0 || joiner !== null) {
        pending.excludeSessionIds = normalizeSessionIds([
          ...pending.excludeSessionIds,
          ...joinedIds,
        ])
        if (joiner !== null && !pending.requestedBy.some((row) => row.sessionId === joiner.sessionId)) {
          pending.requestedBy = [...pending.requestedBy, joiner]
        }
        refreshIntentAfterJoin(pending)
        const who = [...new Set([...(joiner !== null ? [joiner.sessionId] : []), ...joinedIds])]
        log.info(
          `restart ${pending.id}: ${who.map(shortSessionId).join(', ')} joined the pending restart `
            + `(${pending.requestedBy.length} initiator(s), ${pending.excludeSessionIds.length} excluded)`,
        )
        return { ok: true, joined: true, id: pending.id }
      }
      return { ok: false, reason: 'in-progress', id: pending.id }
    }
    const job = {
      id: `restart-${Date.now()}-${process.pid}`,
      at: Date.now(),
      reason: plain(reason) || 'dsh_restart',
      drained: false,
      drainWaitedMs: 0,
      from,
      excludeSessionIds: normalizeSessionIds(excludeSessionIds),
      delayMs,
      requestedBy: requestedByList(requestedBy, from),
    }
    pending = job
    void run(job).catch(async (error) => {
      log.error(`restart ${job.id} crashed: ${error?.stack || error}`)
      if (pending === job) pending = null
      removeIfOwned(intentFile, job.id)
      removeIfOwned(planFile, job.id)
      await notifyFailure(job, `The restart manager crashed: ${error?.message ?? error}`)
    })
    return { ok: true, accepted: true, id: job.id }
  }

  /**
   * Announce a restart that happened just before this process started. Each
   * initiator gets one prompt; a failed prompt is retried after the next start
   * without prompting a successful one twice.
   */
  async function announceAfterStart() {
    const intent = readJsonState(intentFile, null)
    if (!intent || typeof intent !== 'object') return false
    const at = Number(intent.at)
    const age = Date.now() - at
    if (!Number.isFinite(at) || age < 0 || age > (Number(config.intentMaxAgeMs) || 0)) {
      log.info(`restart intent is stale (age=${Number.isFinite(age) ? age : '?'}ms); dropping it`)
      try { rmSync(intentFile, { force: true }) } catch { /* best effort */ }
      return false
    }
    const outcome = readJsonState(outcomeFile, null)
    const failed = outcome
      && String(outcome.id ?? '') === String(intent.id ?? '')
      && outcome.ok === false
    if (Number(intent.pid) === process.pid && Number(intent.announcedAt) === 0 && !failed) {
      // The plugin was reloaded in the same process that wrote this intent, or
      // the restart did not replace the process. Do not claim success.
      log.info(`restart intent belongs to this same process (pid ${process.pid}); not announcing`)
      return false
    }
    if (Number(intent.announcedAt) > 0) return false

    const initiators = readIntentInitiators(intent)
    const reason = plain(intent.reason) || '(not recorded)'
    const text = failed
      ? [
          '[System] DSH is running, but the previous restart command reported a failure.',
          `Error: ${outcome.error ?? 'unknown error'}`,
          'Your earlier dsh_restart request may not have been completed by the service manager. Check the service and retry if needed.',
        ].join('\n')
      : [
          '[System] DSH has restarted successfully.',
          `New process pid ${process.pid}; restart reason: ${reason}.`,
          'Your earlier dsh_restart request has been executed. Continue the work you were doing.',
        ].join('\n')

    for (const [index, initiator] of initiators.entries()) {
      if (initiator.notifiedAt > 0) continue
      const id = plain(intent.id) || 'restart'
      try {
        await ctx.sessionController.prompt({
          requestId: `dsh-restart-done-${id}-${shortSessionId(initiator.sessionId)}-${Date.now()}-${index}`,
          sessionId: initiator.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, new AbortController().signal)
        initiator.notifiedAt = Date.now()
        const next = { ...intent, requestedBy: initiators.map((row) => ({ ...row })) }
        delete next.initiatorNotifiedAt
        writeJsonAtomic(intentFile, next, { mode: 0o600 })
        log.info(
          `restart ${intent.id ?? '?'}: told ${shortSessionId(initiator.sessionId)} the service is back`,
        )
      } catch (error) {
        log.warn(
          `restart ${intent.id ?? '?'}: could not prompt ${shortSessionId(initiator.sessionId)}: `
            + `${error?.message ?? error}`,
        )
      }
    }

    const allNotified = initiators.every((row) => Number(row.notifiedAt) > 0)
    if (allNotified) {
      try {
        rmSync(intentFile, { force: true })
        removeIfOwned(planFile, intent.id)
      } catch {
        // best effort
      }
      return true
    }
    return false
  }

  function dispose() {
    stopped = true
    pending = null
    abort.abort()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }

  return {
    request,
    drain,
    announceAfterStart,
    activeSessions: async () => {
      const items = await sessionRows()
      return items === null ? null : runningSessions(items)
    },
    get pending() {
      return pending ? { ...pending } : null
    },
    intentFile,
    planFile,
    outcomeFile,
    dispose,
  }
}
