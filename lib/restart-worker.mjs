/**
 * Detached restart worker.
 *
 * The worker must outlive the DSH process it restarts. On macOS it is launched
 * as a one-shot launchd job; elsewhere it is a detached child in its own
 * process group. It waits for the configured delay, performs exactly one
 * restart, writes `restart-outcome.json`, and exits. It never talks to Feishu
 * or to the network.
 *
 * Usage: node restart-worker.mjs <dataDir> <planFile> [launchdWorkerLabel]
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { appendLine, formatLog, readJsonState, writeJsonAtomic } from './paths.js'
import { describeMethod, desktopOpenEnvironment, isDesktopHostPlan, resolveMethod } from './supervisor.js'

const execFileAsync = promisify(execFile)
const [dataDirArg, planFileArg, workerLabelArg] = process.argv.slice(2)
const dataDir = String(dataDirArg ?? '')
const planFile = String(planFileArg ?? '')
const workerLabel = String(workerLabelArg ?? '').trim()
const scope = 'dsh-restart-worker'

function plain(value) {
  return String(value ?? '').trim()
}

function log(message) {
  if (dataDir === '') return
  appendLine(join(dataDir, 'restart.log'), formatLog(scope, message))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readPpid(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      const fields = stat.slice(close + 2).trim().split(/\s+/)
      const ppid = Number(fields[1])
      return Number.isFinite(ppid) ? ppid : null
    } catch {
      return null
    }
  }
  try {
    const output = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
    }).trim()
    const ppid = Number(output.split(/\s+/)[0])
    return Number.isFinite(ppid) ? ppid : null
  } catch {
    return null
  }
}

function readProcessName(pid) {
  if (process.platform === 'linux') {
    try {
      return readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
    } catch {
      return ''
    }
  }
  try {
    return execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
    }).trim()
  } catch {
    return ''
  }
}

/** Another Node/DSH host in the ancestor chain must not be mistaken for us. */
export function isNodeProcess(name) {
  const base = String(name ?? '').replace(/^-/, '').split(/[\\/]/).pop().toLowerCase()
  if (base === 'node' || base === 'nodejs' || base === 'bun' || base === 'deno') return true
  if (/^node\d+$/.test(base) || base === 'node.exe') return true
  if (base === 'dsh') return true
  // npm and npx resolve through node when they run a script.
  return base.startsWith('node') && !base.startsWith('nodemailer')
}

/** The old DSH process and its ancestors, nearest first. */
function ancestorPids(startPid) {
  const start = Number(startPid)
  if (!Number.isInteger(start) || start <= 0) return []
  const chain = [start]
  let pid = start
  for (let depth = 0; depth < 16; depth += 1) {
    const ppid = readPpid(pid)
    if (!Number.isInteger(ppid) || ppid <= 1 || chain.includes(ppid)) break
    // A nested DSH started from a shell that is itself inside another DSH must
    // not inherit the outer DSH's launchd/systemd restart decision. Stopping at
    // the next Node host keeps the outer service out of the candidate chain.
    if (isNodeProcess(readProcessName(ppid))) break
    chain.push(ppid)
    pid = ppid
  }
  return chain
}

function readCgroupText(pid) {
  if (process.platform !== 'linux') return ''
  try {
    return readFileSync(`/proc/${Number(pid)}/cgroup`, 'utf8')
  } catch {
    return ''
  }
}

/** `/proc/1/comm`: when it is not systemd, unit units cannot be restarted. */
function readInitName() {
  if (process.platform !== 'linux') return ''
  try {
    return readFileSync('/proc/1/comm', 'utf8').trim()
  } catch {
    return ''
  }
}

/** The Docker/Podman marker file that names the container (if any). */
function readContainerMarker() {
  let marker = ''
  try {
    marker = readFileSync('/run/systemd/container', 'utf8').trim()
  } catch {
    return ''
  }
  return marker
}

function readLaunchdList() {
  if (process.platform !== 'darwin') return ''
  try {
    return execFileSync('launchctl', ['list'], { encoding: 'utf8', timeout: 5_000 })
  } catch {
    return ''
  }
}

function probeLaunchd(label) {
  try {
    return execFileSync(
      'launchctl',
      ['print', `gui/${process.getuid?.() ?? 0}/${label}`],
      { encoding: 'utf8', timeout: 3_000 },
    )
  } catch {
    return null
  }
}

/** Process environments are small files on Linux; read without a shell. */
function readProcessEnv(pid) {
  if (process.platform !== 'linux') return {}
  try {
    const raw = readFileSync(`/proc/${Number(pid)}/environ`, 'utf8')
    const env = {}
    for (const entry of raw.split('\0')) {
      const index = entry.indexOf('=')
      if (index > 0) env[entry.slice(0, index)] = entry.slice(index + 1)
    }
    return env
  } catch {
    return {}
  }
}

/** Process state that `kill(pid, 0)` cannot distinguish from a dead zombie. */
function processAlive(pid) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error?.code === 'ESRCH') return false
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      const state = stat.slice(close + 2).trim()[0]
      if (state === 'Z') return false
    } catch {
      return false
    }
  } else if (process.platform === 'darwin') {
    try {
      const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2_000,
      }).trim()
      if (state.startsWith('Z')) return false
    } catch {
      // Keep the kill(pid, 0) answer when ps itself is unavailable.
    }
  }
  return true
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await sleep(200)
  }
  return !processAlive(pid)
}

/**
 * The environment for the replacement process: the old DSH process's own
 * environment, so it starts the way it was started, without the worker's
 * launchd identity. The relaunch fallback only runs for unsupervised
 * processes, so there is no service manager to re-adopt the replacement.
 */
function relaunchEnvironment(plan) {
  const captured = plan && typeof plan.env === 'object' && plan.env !== null ? plan.env : null
  const env = captured !== null ? { ...process.env, ...captured } : { ...process.env }
  for (const key of [
    'XPC_SERVICE_NAME',
    'XPC_FLAGS',
    'LaunchInstanceID',
    '__CFBundleIdentifier',
    'INVOCATION_ID',
    'JOURNAL_STREAM',
    'SYSTEMD_EXEC_PID',
  ]) {
    delete env[key]
  }
  return env
}

async function performRelaunch(plan) {
  const oldPid = Number(plan.oldPid)
  if (Number.isInteger(oldPid) && oldPid > 1 && oldPid !== process.pid) {
    try {
      process.kill(oldPid, 'SIGTERM')
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
    if (!(await waitForExit(oldPid, 15_000))) {
      log(`process ${oldPid} ignored SIGTERM; sending SIGKILL`)
      try {
        process.kill(oldPid, 'SIGKILL')
      } catch (error) {
        if (error?.code !== 'ESRCH') throw error
      }
      if (!(await waitForExit(oldPid, 5_000))) {
        throw new Error(`old DSH process ${oldPid} did not exit`)
      }
    }
  }

  await sleep(300)
  const relaunch = plan.relaunch && typeof plan.relaunch === 'object' ? plan.relaunch : {}
  const execPath = plain(relaunch.execPath)
  const argv = Array.isArray(relaunch.argv) ? relaunch.argv.map((item) => String(item)) : []
  if (execPath === '' || argv.length === 0) {
    throw new Error('relaunch plan is missing execPath or argv')
  }
  const cwd = plain(relaunch.cwd) || undefined
  const logFile = plain(plan.logFile) || join(dataDir, 'restart.log')
  log(`relaunching ${execPath} in ${cwd ?? '(inherited cwd)'}`)

  const fd = openSync(logFile, 'a')
  try {
    const child = spawn(execPath, argv, {
      cwd,
      env: relaunchEnvironment(plan),
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.unref()
    log(`replacement process started: pid ${child.pid}`)
    return { newPid: child.pid }
  } finally {
    closeSync(fd)
  }
}

/** Full command line of a process (macOS `ps` truncates `comm`). */
function readProcessCommand(pid) {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
    }).trim()
  } catch {
    return ''
  }
}

/** `/Applications/DSH.app/Contents/MacOS/DSH` -> `/Applications/DSH.app`. */
function appBundleFromExecPath(execPath) {
  const match = /^(.*\.app)[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/.exec(String(execPath ?? '').trim())
  return match ? match[1] : ''
}

/** PID of the Desktop GUI main process (the Electron binary with no args). */
function findDesktopMainPid(execPath) {
  try {
    const output = execFileSync('ps', ['-axww', '-o', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 3_000,
    })
    for (const line of output.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      if (match === null) continue
      if (match[2].trim() !== execPath) continue
      return Number(match[1])
    }
  } catch {
    // fall through: no answer
  }
  return 0
}

/**
 * Restart the whole Desktop application.
 *
 * A packaged Desktop host cannot be relaunched by itself: its main process
 * spawns it with an IPC channel for the startup credential and `--port 0`.
 * Instead stop the application main and the host, then reopen the app bundle
 * through LaunchServices, which starts a fresh main process and host.
 *
 * `open -a` succeeding does not mean the app came back: right after the old
 * instance is stopped, Electron's single-instance lock can still be held long
 * enough for the new process to quit itself in under a second. So each open is
 * followed by a check that a new GUI process is alive and stays alive, and a
 * failed attempt is retried.
 */
async function performDesktopRestart(plan) {
  const oldPid = Number(plan.oldPid)
  if (!Number.isInteger(oldPid) || oldPid <= 1) throw new Error('Desktop restart plan is missing oldPid')
  const execPath = plain(plan.relaunch?.execPath)
  const appBundle = appBundleFromExecPath(execPath)
  if (appBundle === '') throw new Error(`cannot locate the Desktop app bundle from ${execPath}`)
  const guiPid = readPpid(oldPid)
  const guiCommand = Number.isInteger(guiPid) && guiPid > 1 ? readProcessCommand(guiPid) : ''
  if (guiCommand === '' || !guiCommand.includes(execPath) || /dsh-desktop-host/.test(guiCommand)) {
    throw new Error(`cannot find the Desktop application process for host pid ${oldPid}`)
  }
  log(`restarting the Desktop application (app pid ${guiPid}, host pid ${oldPid})`)

  const kill = (pid, signal) => {
    try {
      process.kill(pid, signal)
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
  }
  // Stop the application main first so it does not report the host exit as a
  // fatal failure and open a recovery dialog. The host is stopped right after.
  kill(guiPid, 'SIGTERM')
  kill(oldPid, 'SIGTERM')
  for (const [timeoutMs, signal] of [[10_000, 'SIGKILL']]) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && (processAlive(guiPid) || processAlive(oldPid))) {
      await sleep(200)
    }
    for (const pid of [guiPid, oldPid]) {
      if (processAlive(pid)) {
        log(`process ${pid} is still alive; sending ${signal}`)
        kill(pid, signal)
      }
    }
  }
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && (processAlive(guiPid) || processAlive(oldPid))) {
    await sleep(200)
  }
  if (processAlive(guiPid) || processAlive(oldPid)) {
    throw new Error('the Desktop application did not exit')
  }

  // `open` hands the launched app the caller's environment (man open). Drop
  // the worker's ELECTRON_RUN_AS_NODE=1 or the reopened app would start in
  // Node mode and exit before creating its window (see desktopOpenEnvironment).
  const openEnv = desktopOpenEnvironment()

  let newPid = 0
  for (let attempt = 1; attempt <= 10 && newPid === 0; attempt += 1) {
    await sleep(attempt === 1 ? 800 : 1_500)
    try {
      await execFileAsync('open', ['-a', appBundle], { timeout: 15_000, env: openEnv })
    } catch (error) {
      log(`open attempt ${attempt} failed: ${error?.message ?? error}`)
      continue
    }
    const waitUntil = Date.now() + 3_000
    while (Date.now() < waitUntil) {
      const candidate = findDesktopMainPid(execPath)
      if (candidate > 0 && candidate !== guiPid && processAlive(candidate)) {
        // Give Electron a moment to finish starting; a process that exits
        // while still claiming its single-instance lock is not a success.
        await sleep(1_000)
        if (processAlive(candidate) && findDesktopMainPid(execPath) === candidate) {
          newPid = candidate
          break
        }
      }
      await sleep(250)
    }
    if (newPid === 0) log(`open attempt ${attempt}: the Desktop application did not stay up; retrying`)
  }
  if (newPid === 0) throw new Error('the Desktop application did not reopen after the restart')
  log(`Desktop application reopened: ${appBundle} (pid ${newPid})`)
  return { appBundle, newPid }
}

/**
 * A systemd-restart precondition: the unit must exist and PID 1 must be
 * systemd. Inside a container neither is guaranteed; say so instead of
 * running `systemctl`, which would fail with a less useful error.
 */
function assertSystemdUsable(unit, scope) {
  const init = readInitName()
  if (init !== '' && !/^systemd/.test(init)) {
    const marker = readContainerMarker()
    throw new Error(
      `Cannot restart systemd unit ${unit}: PID 1 is "${init}", not systemd`
        + (marker ? ` (container: ${marker})` : '')
        + '. Start DSH under systemd or set restartCommand.',
    )
  }
  const args = scope === 'user'
    ? ['--user', 'cat', unit]
    : ['cat', unit]
  try {
    execFileSync('systemctl', args, {
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}` },
    })
  } catch (error) {
    throw new Error(
      `Cannot restart systemd unit ${unit} (${scope}): ${error?.message ?? error}. `
        + 'Set systemdUnit (or systemdScope) to the unit that owns DSH, or set restartCommand.',
    )
  }
}

async function performRestart(method, plan) {
  if (method.method === 'error') throw new Error(method.hint ? `${method.error}\n${method.hint}` : method.error)
  if (method.method === 'command') {
    const isWindows = process.platform === 'win32'
    const shell = isWindows ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh'
    const args = isWindows ? ['/d', '/s', '/c', method.command] : ['-c', method.command]
    await execFileAsync(shell, args, { timeout: 60_000 })
    return {}
  }
  if (method.method === 'launchd') {
    const uid = process.getuid?.() ?? 0
    await execFileAsync('launchctl', ['kickstart', '-k', `gui/${uid}/${method.label}`], {
      timeout: 30_000,
    })
    return {}
  }
  if (method.method === 'systemd') {
    assertSystemdUsable(method.unit, method.scope)
    const args = method.scope === 'user'
      ? ['--user', 'restart', method.unit]
      : ['restart', method.unit]
    const env = { ...process.env }
    if (method.scope === 'user' && env.XDG_RUNTIME_DIR === undefined && typeof process.getuid === 'function') {
      env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`
    }
    await execFileAsync('systemctl', args, { timeout: 60_000, env })
    return {}
  }
  if (method.method === 'relaunch') return performRelaunch(plan)
  if (method.method === 'desktop') return performDesktopRestart(plan)
  throw new Error(`unknown restart method: ${method.method}`)
}

function writeOutcome(value) {
  if (dataDir === '') return
  try {
    writeJsonAtomic(join(dataDir, 'restart-outcome.json'), value, { mode: 0o600 })
  } catch (error) {
    log(`could not write outcome: ${error?.message ?? error}`)
  }
}

async function main() {
  const plan = readJsonState(planFile, null)
  if (!plan || typeof plan !== 'object') {
    throw new Error(`restart plan was not readable: ${planFile}`)
  }
  const id = plain(plan.id)
  const delayMs = Math.max(0, Number(plan.delayMs) || 0)
  log(`worker ${id || '?'} started (delay=${delayMs}ms)`)

  let method = null
  try {
    const oldPid = Number(plan.oldPid)
    const pidChain = ancestorPids(plan.oldPid)
    // Read the start environment of the old DSH process itself first: it says
    // which job or unit started it, and it works on macOS where the worker's
    // own environment belongs to its one-shot launchd job instead. The plan's
    // captured environment is the fallback when /proc is unavailable.
    const env = {
      ...(plan.env && typeof plan.env === 'object' ? plan.env : {}),
      ...readProcessEnv(oldPid),
    }
    method = resolveMethod({
      supervisor: plan.supervisor,
      restartCommand: plan.restartCommand,
      launchdLabel: plan.launchdLabel,
      launchdListOutput: readLaunchdList(),
      systemdUnit: plan.systemdUnit,
      systemdScope: plan.systemdScope,
      env,
      cgroupText: readCgroupText(oldPid),
      cgroupFor: readCgroupText,
      pidChain,
      platform: process.platform,
      pid: Number.isInteger(oldPid) && oldPid > 0 ? oldPid : process.pid,
      probeLaunchd: process.platform === 'darwin' ? probeLaunchd : null,
      isRoot: process.getuid?.() === 0,
    })
    // A packaged Desktop host is a child of the Electron app main process. It
    // cannot relaunch itself (see isDesktopHostPlan); restart the whole app.
    if (method.method === 'relaunch' && isDesktopHostPlan(plan)) {
      method = { method: 'desktop' }
    }
    log(`chosen method: ${describeMethod(method)}`)
    if (method.method === 'error' && method.hint) log(method.hint)
    await sleep(delayMs)
    const info = await performRestart(method, plan)
    writeOutcome({
      id,
      at: Date.now(),
      ok: true,
      method: method.method,
      detail: describeMethod(method),
      ...info,
    })
    log(`worker ${id || '?'}: restart command completed`)
  } catch (error) {
    const detail = `${error?.code ? `${error.code}: ` : ''}${error?.message ?? error}`
    log(`worker ${id || '?'} failed: ${detail}`)
    writeOutcome({
      id,
      at: Date.now(),
      ok: false,
      error: detail,
      method: method?.method ?? 'unknown',
    })
  }
}

try {
  await main()
} catch (error) {
  log(`worker fatal: ${error?.stack || error}`)
  const plan = readJsonState(planFile, null)
  if (plan && typeof plan === 'object') {
    writeOutcome({
      id: plain(plan.id),
      at: Date.now(),
      ok: false,
      error: `${error?.message ?? error}`,
    })
  }
} finally {
  // A one-shot launchd job has no KeepAlive; remove it so repeated restarts do
  // not accumulate entries. This may terminate the worker, so it is last.
  if (workerLabel !== '') {
    try {
      execFileSync('launchctl', ['remove', workerLabel], { timeout: 5_000 })
    } catch {
      // Already gone (detached fallback or failed submit): that is fine.
    }
  }
}
