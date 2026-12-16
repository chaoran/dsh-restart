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
import { describeMethod, resolveMethod } from './supervisor.js'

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
function isNodeProcess(name) {
  const base = String(name ?? '').split(/[\\/]/).pop().toLowerCase()
  return base === 'node' || base === 'nodejs' || base === 'bun' || base === 'deno'
    || base.startsWith('node')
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

/** The worker is its own launchd job; never leak that identity to DSH. */
function relaunchEnvironment() {
  const env = { ...process.env }
  for (const key of ['XPC_SERVICE_NAME', 'XPC_FLAGS', 'LaunchInstanceID', '__CFBundleIdentifier']) {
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
      env: relaunchEnvironment(),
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

async function performRestart(method, plan) {
  if (method.method === 'error') throw new Error(method.error)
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
    method = resolveMethod({
      supervisor: plan.supervisor,
      restartCommand: plan.restartCommand,
      launchdLabel: plan.launchdLabel,
      launchdListOutput: readLaunchdList(),
      systemdUnit: plan.systemdUnit,
      systemdScope: plan.systemdScope,
      cgroupText: readCgroupText(plan.oldPid),
      pidChain: ancestorPids(plan.oldPid),
      platform: process.platform,
      uid: process.getuid?.() ?? 0,
      probeLaunchd: process.platform === 'darwin' ? probeLaunchd : null,
      isRoot: process.getuid?.() === 0,
    })
    log(`chosen method: ${describeMethod(method)}`)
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
