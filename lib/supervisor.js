/**
 * Pick how a restart will be performed.
 *
 * The decision has two inputs, in this order:
 *   1. the start context: what already started this process
 *      (`XPC_SERVICE_NAME` / `launchctl print` on macOS, `INVOCATION_ID` /
 *      `SYSTEMD_EXEC_PID` / `/proc/<pid>/cgroup` on Linux);
 *   2. the process tree: the DSH process and its ancestors, compared with
 *      `launchctl list` or the process's cgroup.
 *
 * `supervisor: auto` then tries, in order:
 *   1. a non-empty `restartCommand`
 *   2. launchd on macOS
 *   3. systemd on Linux
 *   4. relaunch the same Node process with the same argv and cwd — only when
 *      nothing shows that a service manager owns the process.
 *
 * Every helper is pure and exported so it can be unit-tested without touching
 * a real service manager. Nothing here kills anything by itself.
 */

function plain(value) {
  return String(value ?? '').trim()
}

/** Split one `KEY=value` environment dump (launchctl print) into a map. */
export function parseEnvironmentBlock(text) {
  const map = new Map()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=>\s*(.*?)\s*$/.exec(line)
    if (match !== null) map.set(match[1], match[2])
  }
  return map
}

/**
 * Whether `XPC_SERVICE_NAME` names a launchd job.
 *
 * The GUI login session sets the placeholder `0`, and Xcode/`launchd`
 * session containers set names that contain no resolvable job. Those must not
 * be treated as the DSH job, or `launchctl kickstart` would target nothing.
 */
export function isLaunchdJobName(label) {
  const text = plain(label)
  if (text === '' || text === '0') return false
  if (/^[0-9]+$/.test(text)) return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text) || text.includes('.')
}

/**
 * The launchd job that started this process.
 *
 * On macOS the environment sets `XPC_SERVICE_NAME` to the job's label; the
 * process is running under that job. A placeholder (`0`, numeric) is ignored,
 * and so is a label that belongs to another process (a worker launchd itself
 * started, or a session container such as `application.com.apple.Terminal...`).
 */
export function launchdContext({ env = {}, pid = process.pid, launchdListOutput = '' } = {}) {
  const label = plain(env.XPC_SERVICE_NAME)
  if (!isLaunchdJobName(label)) return { label: '', trusted: false }
  // An empty or unavailable `launchctl list` is a slow-failure case and still
  // counts; only a listed job for this pid with a different label disproves it.
  const owner = parseLaunchdList(launchdListOutput).get(Number(pid))
  if (owner !== undefined && owner !== label) return { label: '', trusted: false }
  return { label, trusted: true }
}

/**
 * Parse `/proc/<pid>/cgroup` into the systemd service that owns the process.
 */
export function parseSystemdCgroup(text) {
  const content = String(text ?? '')
  const matches = [...content.matchAll(/(?:^|\/)([^/\s]+\.service)(?=\/|$|\s)/g)]
  let unit = ''
  for (const match of matches) unit = match[1]
  if (unit === '') return null
  const userScoped = /(?:^|\/)(?:user@\d+\.service|user\.slice)(?:\/|$)/.test(content)
  return { unit, scope: userScoped ? 'user' : 'system' }
}

/**
 * The systemd unit from the start environment, never another Node's unit.
 *
 * - `SYSTEMD_EXEC_PID` names the pid systemd started; when it differs from
 *   this process the environment came from a parent (an `npm start` inside
 *   another service), so the unit is not ours.
 * - A cgroup path that names a unit is decisive.
 * - `INVOCATION_ID` alone means "inside a unit, but the cgroup does not name
 *   it": the caller must supply `systemdUnit`.
 */
export function systemdContext({ env = {}, cgroupText = '', pid = process.pid } = {}) {
  const execRaw = plain(env.SYSTEMD_EXEC_PID)
  const execPid = execRaw === '' ? null : Number(execRaw)
  if (execPid !== null && Number.isInteger(execPid) && execPid > 0 && execPid !== Number(pid)) {
    return { unit: '', scope: 'auto', trusted: false }
  }
  const fromCgroup = parseSystemdCgroup(cgroupText)
  if (fromCgroup !== null) {
    return { unit: fromCgroup.unit, scope: fromCgroup.scope, trusted: true }
  }
  const fromInvocation = plain(env.INVOCATION_ID) !== ''
    || (execPid !== null && Number.isInteger(execPid) && execPid === Number(pid))
  if (fromInvocation) {
    return { unit: '', scope: 'auto', trusted: false, inUnit: true }
  }
  return { unit: '', scope: 'auto', trusted: false }
}

/** Parse `launchctl list` (`PID Status Label`) into pid -> label. */
export function parseLaunchdList(text) {
  const map = new Map()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    if (!/^\d+$/.test(parts[0])) continue
    const label = parts.slice(2).join(' ')
    if (label === '') continue
    const pid = Number(parts[0])
    if (!map.has(pid)) map.set(pid, label)
  }
  return map
}

/** Whether a `launchctl print` description or a job label looks like DSH. */
export function looksLikeDsh(text) {
  return /dsh/i.test(String(text ?? ''))
}

/**
 * Whether a job is a real launchd service owned by a plist/LaunchAgent, as
 * opposed to the application job that macOS LaunchServices submits for a GUI
 * app through runningboardd (`application.com....`). Restarting the latter
 * with `launchctl kickstart -k` does not restart the app the way a developer
 * expects and can fail outright; a packaged DSH Desktop host runs inside such
 * an app job. A real service job has a `path = ...plist` line and a
 * LaunchAgent/LaunchDaemon type.
 */
export function isLaunchdServiceJob(description) {
  const text = String(description ?? '')
  if (text === '') return true
  if (/^\s*path\s*=\s*\(submitted by/m.test(text)) return false
  if (/^\s*managed_by\s*=\s*com\.apple\.runningboard/m.test(text)) return false
  return true
}

/**
 * Whether a captured relaunch plan belongs to the packaged Desktop app's host
 * process. The Desktop main process spawns it with the `dsh-desktop-host`
 * entry, `--expose-internals`, a random port (`--port 0`) and an IPC channel
 * for its startup credential. Killing that host and spawning a second one with
 * the same argv cannot work: the replacement has no IPC parent (it waits for a
 * credential forever) and binds a different port. The whole Desktop app must be
 * restarted instead.
 */
export function isDesktopHostPlan(plan) {
  const argv = Array.isArray(plan?.relaunch?.argv) ? plan.relaunch.argv : []
  return argv.some((arg) => /(?:^|[\\/])dsh-desktop-host[\\/].*index\.js$/i.test(String(arg)))
    || /(?:^|[\\/])dsh-desktop-host[\\/]/.test(String(plan?.relaunch?.argv?.[0] ?? ''))
}

/**
 * The environment to pass to `open -a` when reopening the Desktop app.
 *
 * `open` gives the launched app the caller's environment (man open). The
 * restart worker runs under launchd with ELECTRON_RUN_AS_NODE=1 so the Electron
 * binary acts as Node for restart-worker.mjs; passing that on would make the
 * reopened app start in Node mode and exit before creating its window. The
 * worker's own launchd identity (XPC_SERVICE_NAME) must not leak either.
 */
export function desktopOpenEnvironment(source = process.env) {
  const env = { ...source }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.XPC_SERVICE_NAME
  return env
}

/**
 * Find the launchd job for one of `pidChain` (the DSH process and its
 * ancestors). This is the fallback when the start environment does not say.
 *
 * A manual launch from Terminal has Terminal.app in the ancestor chain, and
 * Terminal is also a launchd job on macOS; both its label and its description
 * name Terminal rather than DSH, so it is never selected. The job's own
 * description is used before its label, which lets generic wrappers be found.
 */
export function detectLaunchdLabel({
  platform = process.platform,
  configuredLabel = '',
  launchdListOutput = '',
  pidChain = [],
  probe = null,
} = {}) {
  const configured = plain(configuredLabel)
  if (configured !== '') return configured
  if (platform !== 'darwin') return ''
  const jobs = parseLaunchdList(launchdListOutput)
  for (const rawPid of pidChain) {
    const pid = Number(rawPid)
    if (!Number.isFinite(pid)) continue
    const label = jobs.get(pid)
    if (!label) continue
    if (typeof probe === 'function') {
      try {
        const description = probe(label)
        if (looksLikeDsh(description) && isLaunchdServiceJob(description)) return label
      } catch {
        // Keep going: an unreadable job cannot be assumed to be DSH.
      }
    }
    // Without a probed description, fall back to the label name only: a
    // GUI app's `application.com....` label is not a launchd service job.
    if (!/^application\./.test(label) && looksLikeDsh(label)) return label
  }
  return ''
}

/**
 * Up to a few launchd jobs found on the process tree, for error messages and
 * logs. Entries are `{ source, label, command }`.
 */
export function launchdCandidates({ pidChain = [], launchdListOutput = '', probe = null } = {}) {
  const jobs = parseLaunchdList(launchdListOutput)
  const rows = []
  const seen = new Set()
  for (const rawPid of pidChain) {
    const label = jobs.get(Number(rawPid))
    if (!label || seen.has(label)) continue
    seen.add(label)
    let command = ''
    if (typeof probe === 'function') {
      try {
        const text = String(probe(label) ?? '')
        const match = /"arguments"\s*=\s*\{([\s\S]*?)\}/.exec(text)
          ?? /"program"\s*=\s*([^\n]+)/.exec(text)
        if (match !== null) command = match[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? ''
      } catch {
        // best effort
      }
    }
    rows.push({ source: 'ancestor', label, command })
  }
  return rows.slice(-4)
}

/** Up to a few systemd-looking units found on the process tree. */
export function systemdCandidates({ pidChain = [], cgroupFor = null } = {}) {
  if (typeof cgroupFor !== 'function') return []
  const rows = []
  const seen = new Set()
  for (const pid of pidChain) {
    let parsed = null
    try {
      parsed = parseSystemdCgroup(cgroupFor(pid))
    } catch {
      parsed = null
    }
    if (parsed === null || seen.has(parsed.unit)) continue
    seen.add(parsed.unit)
    rows.push({ source: 'ancestor', unit: parsed.unit, scope: parsed.scope })
  }
  return rows.slice(-4)
}

function scopeOf(detected, requested, isRoot) {
  const choice = plain(requested).toLowerCase()
  if (['user', 'system'].includes(choice)) return choice
  return detected === 'user' || detected === 'system' ? detected : (isRoot ? 'system' : 'user')
}

/**
 * The systemd unit to restart, from the start environment or the ancestors.
 *
 * @param {object} input
 * @param {Record<string,string>} input.env the DSH process environment
 * @param {string} input.cgroupText the DSH process cgroup
 * @param {number} input.pid the DSH process pid
 * @param {string} input.configuredUnit
 * @param {'auto'|'user'|'system'} input.systemdScope
 * @param {number[]} input.pidChain DSH process and its ancestors
 * @param {(pid:number)=>string} input.cgroupFor read `/proc/<pid>/cgroup`
 * @param {boolean} input.isRoot
 */
export function resolveSystemd({
  env = {},
  cgroupText = '',
  pid = process.pid,
  configuredUnit = '',
  systemdScope = 'auto',
  pidChain = [],
  cgroupFor = null,
  isRoot = false,
} = {}) {
  const configured = plain(configuredUnit)
  const context = systemdContext({ env, cgroupText, pid })
  const candidateUnits = typeof cgroupFor === 'function'
    ? systemdCandidates({ pidChain, cgroupFor })
    : []
  if (configured !== '') {
    return {
      unit: configured,
      scope: scopeOf(context.scope, systemdScope, isRoot),
      source: 'configured',
      candidates: candidateUnits,
      inUnit: true,
    }
  }
  let unit = ''
  if (context.unit !== '') {
    // Validate the unit from the start environment before trusting it: a unit
    // that is not active cannot be restarted by systemctl. When the process
    // tree is unreadable, the start environment is the only evidence there is.
    const ancestor = candidateUnits.find((row) => row.unit === context.unit)
    if (candidateUnits.length === 0 || ancestor !== undefined) unit = context.unit
  }
  if (unit === '' && candidateUnits.length > 0) {
    // Fall back to an ancestor service: the wrapper `node` (npm, npx, a shell)
    // is inside a unit even when DSH's own cgroup does not say so.
    const chosen = candidateUnits[candidateUnits.length - 1]
    return {
      unit: chosen.unit,
      scope: scopeOf(chosen.scope, systemdScope, isRoot),
      source: 'ancestor',
      candidates: candidateUnits,
      inUnit: true,
    }
  }
  if (unit === '') {
    return {
      unit: '',
      scope: scopeOf(context.scope, systemdScope, isRoot),
      source: '',
      candidates: [],
      inUnit: context.inUnit === true,
    }
  }
  return {
    unit,
    scope: scopeOf(context.scope, systemdScope, isRoot),
    source: 'context',
    candidates: [],
    inUnit: true,
  }
}

/**
 * Decide the restart method.
 *
 * Returns either a concrete method or `{ method: 'error' }` with an actionable
 * explanation. `supervised: true` means the process is owned by a service
 * manager: a relaunch would then leave an orphan process behind (or make the
 * supervisor start a second instance), so it is refused and `hint` names what
 * to configure.
 *
 * @param {object} input
 * @param {'auto'|'command'|'launchd'|'systemd'|'relaunch'} input.supervisor
 * @param {string} input.restartCommand
 * @param {string} input.launchdLabel configured label
 * @param {string} input.systemdUnit configured unit
 * @param {'auto'|'user'|'system'} input.systemdScope
 * @param {Record<string,string>} input.env DSH process environment
 * @param {string} input.launchdListOutput output of `launchctl list`
 * @param {string} input.cgroupText contents of the DSH process cgroup
 * @param {number[]} input.pidChain DSH process and its ancestors
 * @param {(label:string)=>string|null} input.probeLaunchd
 * @param {(pid:number)=>string} input.cgroupFor
 * @param {string} input.platform
 * @param {number} input.pid
 * @param {boolean} input.isRoot
 */
export function resolveMethod({
  supervisor = 'auto',
  restartCommand = '',
  launchdLabel = '',
  launchdListOutput = '',
  systemdUnit = '',
  systemdScope = 'auto',
  env = {},
  cgroupText = '',
  pidChain = [],
  platform = process.platform,
  pid = process.pid,
  probeLaunchd = null,
  cgroupFor = null,
  isRoot = false,
} = {}) {
  const command = plain(restartCommand)
  const mode = plain(supervisor).toLowerCase() || 'auto'

  if (mode === 'command') {
    if (command === '') {
      return { method: 'error', error: 'supervisor is "command" but restartCommand is empty.' }
    }
    return { method: 'command', command }
  }
  if (mode !== 'auto' && mode !== 'launchd' && mode !== 'systemd' && mode !== 'relaunch') {
    return { method: 'error', error: `unknown supervisor "${mode}"` }
  }
  if (mode === 'relaunch') return { method: 'relaunch' }

  const configuredLabel = plain(launchdLabel)
  const launchdList = platform === 'darwin' ? launchdListOutput : ''
  const launchd = launchdContext({ env, pid, launchdListOutput: launchdList })
  const detectedLabel = configuredLabel !== ''
    ? configuredLabel
    : (launchd.trusted ? launchd.label : detectLaunchdLabel({
      platform,
      launchdListOutput: launchdList,
      pidChain,
      probe: probeLaunchd,
    }))
  const systemd = resolveSystemd({
    env,
    cgroupText,
    pid,
    configuredUnit: systemdUnit,
    systemdScope,
    pidChain,
    cgroupFor,
    isRoot,
  })

  if (mode === 'launchd') {
    if (detectedLabel === '') {
      return {
        method: 'error',
        error: 'supervisor is "launchd" but no launchd label could be determined; set launchdLabel.',
      }
    }
    return { method: 'launchd', label: detectedLabel, source: configuredLabel !== '' ? 'configured' : 'detected' }
  }
  if (mode === 'systemd') {
    if (systemd.unit === '') {
      return {
        method: 'error',
        error: 'supervisor is "systemd" but no systemd service unit could be determined; set systemdUnit.',
      }
    }
    return { method: 'systemd', unit: systemd.unit, scope: systemd.scope, source: systemd.source }
  }

  // auto
  if (command !== '') return { method: 'command', command }
  if (platform === 'darwin' && detectedLabel !== '') {
    return { method: 'launchd', label: detectedLabel, source: configuredLabel !== '' ? 'configured' : 'detected' }
  }
  if (platform === 'linux' && systemd.unit !== '') {
    return { method: 'systemd', unit: systemd.unit, scope: systemd.scope, source: systemd.source }
  }

  // Relaunch is the last resort, and only for a process no service manager
  // owns: restarting a supervised process from outside leaves a dead unit or
  // lets the supervisor start a second instance.
  // A job that predates the DSH subtree exists for every macOS launch (the
  // login shell's job), so only a job that also starts the DSH script counts;
  // a launchd label adopted from the start environment always counts.
  const relatives = [pid, ...pidChain].map(Number)
  const dshJob = [...parseLaunchdList(launchdList)].some(([jobPid, jobLabel]) => {
    if (!relatives.includes(jobPid)) return false
    // A GUI application job (`application.com....`, managed by runningboardd)
    // is not a launchd service that owns the process: a packaged Desktop DSH
    // host runs under one, and treating it as supervised would refuse the
    // relaunch fallback without a service manager to restart it instead.
    if (/^application\./.test(jobLabel)) return false
    if (typeof probeLaunchd === 'function') {
      try {
        const description = probeLaunchd(jobLabel)
        return isLaunchdServiceJob(description) && looksLikeDsh(description)
      } catch {
        return false
      }
    }
    return looksLikeDsh(jobLabel)
  })
  const supervised = platform === 'darwin'
    ? Boolean(launchd.label || dshJob)
    : Boolean(systemd.inUnit)
  if (supervised) {
    return {
      method: 'error',
      supervised: true,
      hint: relaunchHint({ platform, launchd, launchdList, pidChain, probeLaunchd, systemd }),
      error: `This DSH process is supervised by ${platform === 'darwin' ? 'launchd' : 'systemd'}, `
        + 'so a relaunch would leave a dead unit or start a second instance. '
        + `Configure ${platform === 'darwin' ? 'launchdLabel' : 'systemdUnit'} and retry.`,
    }
  }
  return { method: 'relaunch' }
}

/** A short explanation of why relaunch was refused and what to configure. */
export function relaunchHint({
  platform = process.platform,
  launchd = { label: '' },
  launchdList = '',
  pidChain = [],
  probeLaunchd = null,
  systemd = { candidates: [] },
} = {}) {
  if (platform === 'darwin') {
    const found = launchdCandidates({ pidChain, launchdListOutput: launchdList, probe: probeLaunchd })
    const label = launchd.label || found.map((row) => row.label).join(' | ')
    const command = found.map((row) => row.command).filter(Boolean)[0] ?? ''
    return [
      'launchd owns this process, but the restart could not determine the job label.',
      label ? `launchd label(s) on the process tree: ${label}` : '',
      command ? `start command: ${command}` : '',
      'Add to your profile patch: `launchdLabel: <the label above>`.',
    ].filter(Boolean).join('\n')
  }
  const units = Array.isArray(systemd?.candidates) && systemd.candidates.length > 0
    ? systemd.candidates.map((row) => `${row.unit} (${row.scope})`).join(' | ')
    : ''
  return [
    'systemd owns this process, but the restart could not determine the service unit.',
    units ? `candidate unit(s) on the process tree: ${units}` : '',
    'Add to your profile patch: `systemdUnit: <the unit above>`.',
  ].filter(Boolean).join('\n')
}

/** A short, log-safe description of the chosen method. */
export function describeMethod(method) {
  if (!method || typeof method !== 'object') return 'unknown'
  switch (method.method) {
    case 'command': return 'custom restartCommand'
    case 'launchd': return `launchd job ${method.label}`
    case 'systemd': return `${method.scope} systemd unit ${method.unit}`
    case 'relaunch': return 'relaunching the same Node process'
    case 'desktop': return 'restarting the Desktop application'
    case 'error': return `no safe restart method: ${method.error}`
    default: return String(method.method ?? 'unknown')
  }
}
