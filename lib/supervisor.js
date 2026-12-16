/**
 * Pick how a restart will be performed.
 *
 * Order for `supervisor: auto`:
 *   1. an explicit `restartCommand`
 *   2. launchd (macOS), when the running DSH belongs to a launchd job
 *   3. systemd (Linux), when the running DSH belongs to a service unit
 *   4. relaunch the same Node process with the same argv and cwd
 *
 * The detection helpers are exported so they can be unit-tested without
 * touching a real service manager. Nothing here kills anything by itself.
 */

function plain(value) {
  return String(value ?? '').trim()
}

/** Parse `/proc/<pid>/cgroup` into the systemd service that owns the process. */
export function parseSystemdCgroup(text) {
  const content = String(text ?? '')
  const matches = [...content.matchAll(/(?:^|\/)([^/\s]+\.service)(?=\/|$|\s)/g)]
  let unit = ''
  for (const match of matches) unit = match[1]
  if (unit === '') return null
  const userScoped = /(?:^|\/)(?:user@\d+\.service|user\.slice)(?:\/|$)/.test(content)
  return { unit, scope: userScoped ? 'user' : 'system' }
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

/**
 * Find a launchd job for one of `pidChain` (the DSH process and its ancestors).
 *
 * A manual launch from Terminal has Terminal.app in the ancestor chain, and
 * Terminal is also a launchd job on macOS. To avoid restarting the terminal,
 * only accept a job whose label or `launchctl print` description mentions
 * "dsh". A configured label is trusted without this check.
 */
export function detectLaunchdLabel({
  platform = process.platform,
  configuredLabel = '',
  launchdListOutput = '',
  pidChain = [],
  uid = process.getuid?.() ?? 0,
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
    if (/dsh/i.test(label)) return label
    if (typeof probe === 'function') {
      try {
        if (/dsh/i.test(String(probe(label) ?? ''))) return label
      } catch {
        // An unreadable job cannot be assumed to be DSH; keep looking.
      }
    }
  }
  return ''
}

/**
 * Decide the restart method.
 *
 * @param {object} input
 * @param {'auto'|'command'|'launchd'|'systemd'|'relaunch'} input.supervisor
 * @param {string} input.restartCommand
 * @param {string} input.launchdLabel configured label
 * @param {string} input.launchdListOutput output of `launchctl list`
 * @param {string} input.systemdUnit configured unit
 * @param {'auto'|'user'|'system'} input.systemdScope
 * @param {string} input.cgroupText contents of the DSH process's cgroup file
 * @param {number[]} input.pidChain DSH process and its ancestors
 * @param {string} input.platform
 * @param {number} input.uid
 * @param {(label:string)=>string|null} input.probeLaunchd
 * @param {boolean} input.isRoot
 */
export function resolveMethod({
  supervisor = 'auto',
  restartCommand = '',
  launchdLabel = '',
  launchdListOutput = '',
  systemdUnit = '',
  systemdScope = 'auto',
  cgroupText = '',
  pidChain = [],
  platform = process.platform,
  uid = process.getuid?.() ?? 0,
  probeLaunchd = null,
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
  if (mode === 'relaunch') return { method: 'relaunch' }
  if (mode !== 'auto' && mode !== 'launchd' && mode !== 'systemd') {
    return { method: 'error', error: `unknown supervisor "${mode}"` }
  }

  const detectedLaunchd = detectLaunchdLabel({
    platform,
    configuredLabel: launchdLabel,
    launchdListOutput,
    pidChain,
    uid,
    probe: probeLaunchd,
  })
  const detectedSystemd = parseSystemdCgroup(cgroupText)
  const configuredUnit = plain(systemdUnit)
  const unit = configuredUnit || detectedSystemd?.unit || ''
  const scopeChoice = ['user', 'system'].includes(plain(systemdScope).toLowerCase())
    ? plain(systemdScope).toLowerCase()
    : 'auto'
  const scope = scopeChoice === 'auto'
    ? (detectedSystemd?.scope || (isRoot ? 'system' : 'user'))
    : scopeChoice

  if (mode === 'launchd') {
    if (detectedLaunchd === '') {
      return {
        method: 'error',
        error: 'supervisor is "launchd" but no launchd label could be determined; set launchdLabel.',
      }
    }
    return { method: 'launchd', label: detectedLaunchd }
  }
  if (mode === 'systemd') {
    if (unit === '') {
      return {
        method: 'error',
        error: 'supervisor is "systemd" but no systemd service unit could be determined; set systemdUnit.',
      }
    }
    return { method: 'systemd', unit, scope }
  }

  // auto
  if (command !== '') return { method: 'command', command }
  if (platform === 'darwin' && detectedLaunchd !== '') return { method: 'launchd', label: detectedLaunchd }
  if (platform === 'linux' && unit !== '') return { method: 'systemd', unit, scope }
  return { method: 'relaunch' }
}

/** A short, log-safe description of the chosen method. */
export function describeMethod(method) {
  if (!method || typeof method !== 'object') return 'unknown'
  switch (method.method) {
    case 'command': return 'custom restartCommand'
    case 'launchd': return `launchd job ${method.label}`
    case 'systemd': return `${method.scope} systemd unit ${method.unit}`
    case 'relaunch': return 'relaunching the same Node process'
    case 'error': return `configuration error: ${method.error}`
    default: return String(method.method ?? 'unknown')
  }
}
