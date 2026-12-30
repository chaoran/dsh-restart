import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAgentRestartTool, isRestartToolAgent } from '../lib/agent-restart.js'
import { installAgentRestartTools } from '../index.js'
import { resolveConfig } from '../lib/config.js'
import { createRestartManager, launchRestartWorker, launchdSubmitArgs, runningSessions } from '../lib/restart.js'
import {
  describeMethod,
  desktopOpenEnvironment,
  detectLaunchdLabel,
  isDesktopHostPlan,
  isLaunchdJobName,
  isLaunchdServiceJob,
  launchdContext,
  parseLaunchdList,
  parseSystemdCgroup,
  resolveMethod,
  resolveSystemd,
  systemdContext,
} from '../lib/supervisor.js'

const workerFile = fileURLToPath(new URL('../lib/restart-worker.mjs', import.meta.url))
const quietLog = {
  info() {},
  warn() {},
  error() {},
  log() {},
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

async function waitFor(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return false
}

test('config defaults and env overrides', () => {
  const previous = process.env.DSH_RESTART_DATA_DIR
  process.env.DSH_RESTART_DATA_DIR = '/tmp/dsh-restart-env'
  try {
    const config = resolveConfig({})
    assert.equal(config.enabled, true)
    assert.equal(config.dataDir, '/tmp/dsh-restart-env')
    assert.equal(config.supervisor, 'auto')
    assert.equal(config.drainTimeoutMs, 28_800_000)
    assert.equal(config.delayMs, 3_000)
    assert.equal(config.pollIntervalMs, 2_000)
  } finally {
    if (previous === undefined) delete process.env.DSH_RESTART_DATA_DIR
    else process.env.DSH_RESTART_DATA_DIR = previous
  }
  const explicit = resolveConfig({ dataDir: '/tmp/explicit', drainTimeoutMs: 42, supervisor: 'nonsense' })
  assert.equal(explicit.dataDir, '/tmp/explicit')
  assert.equal(explicit.drainTimeoutMs, 42)
  assert.equal(explicit.supervisor, 'auto')
  assert.equal(resolveConfig({ enabled: false }).enabled, false)
})

test('the drain waits for every running session except the initiator', () => {
  const now = 1_000_000
  const rows = [
    { sessionId: 'main-1', running: true, origin: undefined, updatedAt: now - 500 },
    { sessionId: 'sub-1', running: true, origin: 'subagent', parentSessionId: 'main-1', updatedAt: now },
    { sessionId: 'idle', running: false, updatedAt: now },
    { sessionId: 'initiator', running: true, updatedAt: now },
    { sessionId: '', running: true },
  ]
  assert.deepEqual(
    runningSessions(rows, { excludeSessionIds: ['initiator'] }).map((row) => row.sessionId),
    ['sub-1', 'main-1'],
  )
  assert.deepEqual(runningSessions(null), [])
})

test('systemd cgroup parsing finds the service and its scope', () => {
  assert.deepEqual(
    parseSystemdCgroup('0::/system.slice/dsh-web.service\n'),
    { unit: 'dsh-web.service', scope: 'system' },
  )
  assert.deepEqual(
    parseSystemdCgroup('0::/user.slice/user-501.slice/user@501.service/app.slice/dsh-web.service\n'),
    { unit: 'dsh-web.service', scope: 'user' },
  )
  assert.equal(parseSystemdCgroup('0::/user.slice/user-501.slice/session-2.scope\n'), null)
})

test('launchd detection ignores an unrelated Terminal job', () => {
  const jobs = parseLaunchdList([
    '200\t0\tai.deepseek.dshweb',
    '100\t0\tcom.apple.Terminal',
    '-\t0\tnot-running',
  ].join('\n'))
  assert.equal(jobs.get(200), 'ai.deepseek.dshweb')
  assert.equal(jobs.get(100), 'com.apple.Terminal')

  const found = detectLaunchdLabel({
    platform: 'darwin',
    launchdListOutput: '200\t0\tai.deepseek.dshweb\n100\t0\tcom.apple.Terminal\n',
    pidChain: [300, 250, 200],
    probe: () => 'not dsh',
  })
  assert.equal(found, 'ai.deepseek.dshweb')

  const terminalOnly = detectLaunchdLabel({
    platform: 'darwin',
    launchdListOutput: '100\t0\tcom.apple.Terminal\n',
    pidChain: [300, 100],
    probe: () => '/System/Applications/Utilities/Terminal.app',
  })
  assert.equal(terminalOnly, '')
  // A wrapper job may have a generic label; its launchctl description names
  // the DSH script, so the job is still recognized.
  assert.equal(detectLaunchdLabel({
    platform: 'darwin',
    launchdListOutput: '100\t0\tcom.example.agent\n',
    pidChain: [300, 100],
    probe: () => 'args = /bin/bash /Users/me/bin/dsh-web-service.sh',
  }), 'com.example.agent')
  assert.equal(detectLaunchdLabel({
    platform: 'darwin',
    configuredLabel: 'com.example.explicit',
    launchdListOutput: '',
  }), 'com.example.explicit')
})

test('a Desktop application job is not mistaken for a launchd service', () => {
  // macOS LaunchServices submits a GUI app through runningboardd as an
  // `application.com....` job. A packaged DSH Desktop host runs inside one;
  // treating it as a service would make the worker `launchctl kickstart` the
  // app's job instead of the DSH service (and crash-relaunching the app).
  const appLabel = 'application.com.deepseek.dsh.35687663.35688219'
  const appDescription = [
    'gui/501/application.com.deepseek.dsh = {',
    '\tactive count = 7',
    '\tpath = (submitted by runningboardd.475)',
    '\ttype = Submitted',
    '\tmanaged_by = com.apple.runningboard',
    '\tstate = running',
    '\tprogram = /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '}',
  ].join('\n')
  assert.equal(isLaunchdServiceJob(appDescription), false)
  assert.equal(isLaunchdServiceJob('path = /Users/x/Library/LaunchAgents/ai.deepseek.dshweb.plist'), true)
  assert.equal(isLaunchdServiceJob(''), true)

  // A chain containing a real service job below the app job still picks the
  // service job (a wrapper job whose descendant is the service).
  assert.equal(detectLaunchdLabel({
    platform: 'darwin',
    launchdListOutput: `17336 0 ${appLabel}\n651 0 ai.deepseek.dshweb\n`,
    pidChain: [17336, 651],
    probe: (label) => (label === appLabel
      ? appDescription
      : 'path = /Users/x/Library/LaunchAgents/ai.deepseek.dshweb.plist\nprogram = /bin/bash\narguments = { /bin/bash /Users/x/.dsh/bin/dsh-web-service.sh }'),
  }), 'ai.deepseek.dshweb')

  // A Desktop host's own chain is only the application job (the real DSH web
  // service runs as a separate process). Detection yields no label, so the
  // relaunch fallback can run instead of restarting an unrelated service.
  assert.equal(detectLaunchdLabel({
    platform: 'darwin',
    launchdListOutput: `17336 0 ${appLabel}\n651 0 ai.deepseek.dshweb\n`,
    pidChain: [17363, 17336],
    probe: (label) => (label === appLabel
      ? appDescription
      : 'path = /Users/x/Library/LaunchAgents/ai.deepseek.dshweb.plist\nprogram = /bin/bash'),
  }), '')
})

test('resolveMethod follows the documented priority', () => {
  const base = {
    supervisor: 'auto',
    platform: 'linux',
    pid: 42,
    cgroupText: '0::/user.slice/user-501.slice/user@501.service/app.slice/dsh-web.service\n',
    pidChain: [42],
  }
  assert.deepEqual(resolveMethod({ ...base, restartCommand: 'touch /tmp/x' }), {
    method: 'command',
    command: 'touch /tmp/x',
  })
  assert.deepEqual(resolveMethod(base), {
    method: 'systemd',
    unit: 'dsh-web.service',
    scope: 'user',
    source: 'context',
  })
  assert.deepEqual(resolveMethod({ ...base, systemdUnit: 'custom.service', systemdScope: 'system' }), {
    method: 'systemd',
    unit: 'custom.service',
    scope: 'system',
    source: 'configured',
  })
  assert.deepEqual(resolveMethod({
    platform: 'darwin',
    launchdListOutput: '42 0 ai.deepseek.dshweb\n',
    pidChain: [42],
  }), { method: 'launchd', label: 'ai.deepseek.dshweb', source: 'detected' })
  assert.deepEqual(resolveMethod({ platform: 'darwin', pid: 42, pidChain: [42] }), { method: 'relaunch' })
  assert.equal(resolveMethod({ supervisor: 'command', restartCommand: '' }).method, 'error')
  assert.equal(resolveMethod({ supervisor: 'launchd', platform: 'darwin' }).method, 'error')
  assert.equal(resolveMethod({ supervisor: 'systemd', platform: 'linux' }).method, 'error')
  assert.equal(resolveMethod({ supervisor: 'relaunch' }).method, 'relaunch')
  assert.equal(describeMethod({ method: 'systemd', scope: 'user', unit: 'x.service' }), 'user systemd unit x.service')
})

test('a placeholder XPC_SERVICE_NAME is never treated as a launchd job', () => {
  // The GUI login session exports XPC_SERVICE_NAME=0 for every process in it;
  // treating that as a job would make `launchctl kickstart` target nothing.
  assert.equal(isLaunchdJobName('0'), false)
  assert.equal(isLaunchdJobName('123'), false)
  assert.equal(isLaunchdJobName(''), false)
  assert.equal(isLaunchdJobName('ai.deepseek.dshweb'), true)
  assert.deepEqual(launchdContext({ env: { XPC_SERVICE_NAME: '0' }, pid: 42 }), {
    label: '',
    trusted: false,
  })
  // With the placeholder ignored, the real job is found from the process tree.
  const resolved = resolveMethod({
    platform: 'darwin',
    env: { XPC_SERVICE_NAME: '0' },
    pid: 42,
    pidChain: [42],
    launchdListOutput: '42 0 ai.deepseek.dshweb\n',
  })
  assert.equal(resolved.method, 'launchd')
  assert.equal(resolved.label, 'ai.deepseek.dshweb')
  // And a placeholder alone does not block the relaunch fallback either.
  assert.equal(resolveMethod({ platform: 'darwin', env: { XPC_SERVICE_NAME: '0' }, pid: 42, pidChain: [42] }).method, 'relaunch')
})

test('the start environment decides the launchd job before the process tree', () => {
  // XPC_SERVICE_NAME is set by launchd on the process itself: no probing and no
  // slug matching is needed, even when the `launchctl list` output is missing.
  assert.deepEqual(launchdContext({ env: { XPC_SERVICE_NAME: 'ai.deepseek.dshweb' }, pid: 42 }), {
    label: 'ai.deepseek.dshweb',
    trusted: true,
  })
  // A label that another process owns is not this process's job.
  assert.deepEqual(launchdContext({
    env: { XPC_SERVICE_NAME: 'dsh-restart-worker' },
    pid: 42,
    launchdListOutput: '42 0 ai.deepseek.dshweb\n',
  }), { label: '', trusted: false })
  assert.deepEqual(resolveMethod({
    platform: 'darwin',
    env: { XPC_SERVICE_NAME: 'com.example.wrapper' },
    pid: 42,
    pidChain: [42],
  }), { method: 'launchd', label: 'com.example.wrapper', source: 'detected' })
})

test('systemd detection uses the unit that owns DSH and never reuses the wrapper node', () => {
  const mainUnit = '0::/user.slice/user-501.slice/user@501.service/app.slice/dsh.service\n'
  assert.deepEqual(systemdContext({ cgroupText: mainUnit, pid: 42, env: { SYSTEMD_EXEC_PID: '42' } }), {
    unit: 'dsh.service',
    scope: 'user',
    trusted: true,
  })
  // `npm start` inside a service: DSH's own cgroup says session scope, the
  // wrapper node is in the unit's cgroup, and SYSTEMD_EXEC_PID names the parent.
  const cgroupFor = (pid) => (pid === 40 ? mainUnit : '0::/user.slice/user-501.slice/session-3.scope\n')
  const systemd = resolveSystemd({
    env: { SYSTEMD_EXEC_PID: '40', INVOCATION_ID: 'abc' },
    cgroupText: cgroupFor(42),
    pid: 42,
    pidChain: [42, 41, 40],
    cgroupFor,
  })
  assert.equal(systemd.unit, 'dsh.service')
  assert.equal(systemd.scope, 'user')
  assert.equal(systemd.source, 'ancestor')

  // No cgroup evidence and no configured unit: systemd is not claimed just
  // because an inherited INVOCATION_ID is present.
  assert.deepEqual(resolveSystemd({
    env: { INVOCATION_ID: 'abc', SYSTEMD_EXEC_PID: '42' },
    pid: 42,
    pidChain: [42],
  }), {
    unit: '',
    scope: 'user',
    source: '',
    candidates: [],
    inUnit: true,
  })
})

test('relaunch is refused when a service manager owns the process', () => {
  // A label in the start environment is used as-is when `launchctl list` does
  // not contradict it: generic labels are accepted.
  const supervised = resolveMethod({
    platform: 'darwin',
    env: { XPC_SERVICE_NAME: 'com.example.wrapper' },
    pid: 42,
    pidChain: [42],
    probeLaunchd: () => '',
  })
  assert.equal(supervised.method, 'launchd')
  assert.equal(supervised.label, 'com.example.wrapper')

  // A leaked label that `launchctl list` attributes to another process is not
  // trusted; the ancestor job is still found and used.
  const contradicted = resolveMethod({
    platform: 'darwin',
    env: { XPC_SERVICE_NAME: 'com.example.wrapper' },
    pid: 42,
    pidChain: [42],
    launchdListOutput: '42 0 ai.deepseek.dshweb\n',
    probeLaunchd: () => 'args = /bin/bash /Users/me/bin/dsh-web-service.sh',
  })
  assert.equal(contradicted.method, 'launchd')
  assert.equal(contradicted.label, 'ai.deepseek.dshweb')

  const refused = resolveMethod({
    platform: 'darwin',
    env: {},
    pid: 42,
    pidChain: [42],
    launchdListOutput: '42 0 com.apple.Terminal\n',
    probeLaunchd: (label) => (label === 'com.apple.Terminal' ? 'Terminal.app' : ''),
  })
  // Terminal is not DSH, so nothing shows a DSH supervisor: relaunch is fine.
  assert.equal(refused.method, 'relaunch')

  const linuxRefused = resolveMethod({
    platform: 'linux',
    env: { INVOCATION_ID: 'abc', SYSTEMD_EXEC_PID: '42' },
    pid: 42,
    pidChain: [42],
  })
  assert.equal(linuxRefused.method, 'error')
  assert.equal(linuxRefused.supervised, true)
  assert.match(linuxRefused.hint, /systemdUnit/)
})

test('after a restart the initiating conversation is told the service is back', async () => {
  const dataDir = tempDir('dsh-restart-after-')
  const prompts = []
  const manager = createRestartManager({
    ctx: {
      sessionController: {
        async list() { return { items: [] } },
        async prompt(request) { prompts.push(request) },
      },
    },
    config: resolveConfig({ dataDir, intentMaxAgeMs: 60_000 }),
    dataDir,
    log: quietLog,
    startWorker: async () => ({ via: 'test' }),
  })
  writeFileSync(join(dataDir, 'restart-intent.json'), JSON.stringify({
    version: 2,
    id: 'restart-test',
    at: Date.now(),
    pid: 1,
    reason: 'agent asked',
    drained: true,
    drainWaitedMs: 122,
    requestedBy: [
      {
        sessionId: 'session-0123abcd-0000',
        cwd: '/tmp/ws',
        agentPreset: 'standard',
        from: 'agent:0123abcd',
        notifiedAt: 0,
      },
    ],
    announcedAt: 0,
  }))
  assert.equal(await manager.announceAfterStart(), true)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'session-0123abcd-0000')
  assert.match(prompts[0].content[0].text, /DSH has restarted successfully/)
  assert.equal(existsSync(join(dataDir, 'restart-intent.json')), false)
  manager.dispose()
})

test('a v1 intent still prompts its initiator and removes itself', async () => {
  const dataDir = tempDir('dsh-restart-v1-')
  const prompts = []
  const manager = createRestartManager({
    ctx: {
      sessionController: {
        async list() { return { items: [] } },
        async prompt(request) { prompts.push(request) },
      },
    },
    config: resolveConfig({ dataDir, intentMaxAgeMs: 60_000 }),
    dataDir,
    log: quietLog,
    startWorker: async () => ({ via: 'test' }),
  })
  writeFileSync(join(dataDir, 'restart-intent.json'), JSON.stringify({
    version: 1,
    id: 'restart-v1',
    at: Date.now(),
    pid: 1,
    reason: 'legacy',
    drained: true,
    requestedBy: {
      sessionId: 'session-v1aa0000-1111',
      cwd: '/tmp/ws',
      agentPreset: 'standard',
      from: 'agent:v1aa0000',
    },
    initiatorNotifiedAt: 0,
    announcedAt: 0,
  }))
  assert.equal(await manager.announceAfterStart(), true)
  assert.deepEqual(prompts.map((request) => request.sessionId), ['session-v1aa0000-1111'])
  assert.equal(existsSync(join(dataDir, 'restart-intent.json')), false)
  manager.dispose()
})

test('a worker failure recorded before startup is reported instead of "restarted"', async () => {
  const dataDir = tempDir('dsh-restart-after-fail-')
  const prompts = []
  const manager = createRestartManager({
    ctx: {
      sessionController: {
        async list() { return { items: [] } },
        async prompt(request) { prompts.push(request) },
      },
    },
    config: resolveConfig({ dataDir, intentMaxAgeMs: 60_000 }),
    dataDir,
    log: quietLog,
    startWorker: async () => ({ via: 'test' }),
  })
  writeFileSync(join(dataDir, 'restart-intent.json'), JSON.stringify({
    version: 2,
    id: 'restart-failed',
    at: Date.now(),
    pid: 1,
    reason: 'test',
    drained: true,
    requestedBy: [{ sessionId: 'session-0123abcd-0000', notifiedAt: 0 }],
    announcedAt: 0,
  }))
  writeFileSync(join(dataDir, 'restart-outcome.json'), JSON.stringify({
    id: 'restart-failed',
    at: Date.now(),
    ok: false,
    error: 'systemctl failed',
  }))
  assert.equal(await manager.announceAfterStart(), true)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].content[0].text, /reported a failure/)
  assert.match(prompts[0].content[0].text, /systemctl failed/)
  assert.doesNotMatch(prompts[0].content[0].text, /has restarted successfully/)
  assert.equal(existsSync(join(dataDir, 'restart-intent.json')), false)
  manager.dispose()
})

test('a restart request writes the intent and plan, then schedules one worker', async () => {
  const dataDir = tempDir('dsh-restart-request-')
  const scheduled = []
  const prompts = []
  const manager = createRestartManager({
    ctx: {
      sessionController: {
        async list() { return { items: [] } },
        async prompt(request) { prompts.push(request) },
      },
    },
    config: resolveConfig({ dataDir, delayMs: 0, outcomeWaitMs: 100 }),
    dataDir,
    log: quietLog,
    startWorker: async (options) => {
      scheduled.push(options)
      return { via: 'test' }
    },
  })
  try {
    const result = manager.request({
      reason: 'test restart',
      from: 'agent:0123abcd',
      excludeSessionIds: ['session-0123abcd-0000'],
      requestedBy: {
        sessionId: 'session-0123abcd-0000',
        cwd: '/tmp/ws',
        agentPreset: 'standard',
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.accepted, true)
    assert.equal(await waitFor(() => scheduled.length === 1), true, 'worker was not scheduled')

    const intent = JSON.parse(readFileSync(join(dataDir, 'restart-intent.json'), 'utf8'))
    assert.equal(intent.version, 2)
    assert.equal(intent.id, result.id)
    assert.equal(intent.pid, process.pid)
    assert.deepEqual(intent.requestedBy.map((row) => row.sessionId), ['session-0123abcd-0000'])
    assert.equal(intent.requestedBy[0].notifiedAt, 0)
    const plan = JSON.parse(readFileSync(join(dataDir, 'restart-plan.json'), 'utf8'))
    assert.equal(plan.id, result.id)
    assert.equal(plan.oldPid, process.pid)
    assert.equal(plan.relaunch.execPath, process.execPath)
    assert.equal(plan.relaunch.cwd, process.cwd())
    assert.ok(Array.isArray(plan.relaunch.argv))
    assert.equal(plan.logFile, join(dataDir, 'restart.log'))
    assert.equal(prompts.length, 0)
  } finally {
    manager.dispose()
  }
})

test('a second conversation joins a pending restart without a duplicate worker', async () => {
  const dataDir = tempDir('dsh-restart-join-')
  const scheduled = []
  const prompts = []
  const items = [
    { sessionId: 'session-aaaa1111-0000', running: true, updatedAt: Date.now() },
    { sessionId: 'session-bbbb2222-0000', running: true, updatedAt: Date.now() },
    { sessionId: 'session-cccc3333-0000', running: true, updatedAt: Date.now() },
  ]
  const manager = createRestartManager({
    ctx: {
      sessionController: {
        async list() { return { items } },
        async prompt(request) { prompts.push(request) },
      },
    },
    config: resolveConfig({ dataDir, delayMs: 0, drainTimeoutMs: 10_000, pollIntervalMs: 50 }),
    dataDir,
    log: quietLog,
    startWorker: async (options) => {
      scheduled.push(options)
      return { via: 'test' }
    },
  })
  try {
    const first = manager.request({
      reason: 'first',
      from: 'agent:aaaa1111',
      excludeSessionIds: ['session-aaaa1111-0000'],
      requestedBy: { sessionId: 'session-aaaa1111-0000' },
    })
    assert.equal(first.ok, true)
    const second = manager.request({
      reason: 'second',
      from: 'agent:bbbb2222',
      excludeSessionIds: ['session-bbbb2222-0000'],
      requestedBy: { sessionId: 'session-bbbb2222-0000' },
    })
    assert.equal(second.ok, true)
    assert.equal(second.joined, true)
    assert.equal(second.id, first.id)
    assert.deepEqual(manager.pending.excludeSessionIds.slice().sort(), [
      'session-aaaa1111-0000',
      'session-bbbb2222-0000',
    ])
    assert.equal(manager.pending.requestedBy.length, 2)
    assert.equal(scheduled.length, 0, 'the third running conversation must still block the drain')
    assert.equal(prompts.length, 0)
  } finally {
    manager.dispose()
  }
})

test('a timed-out drain cancels the restart and tells the initiator', async () => {
  const dataDir = tempDir('dsh-restart-timeout-')
  let workerCalls = 0
  const prompts = []
  const manager = createRestartManager({
    ctx: {
      sessionController: {
        async list() {
          return { items: [{ sessionId: 'session-other000-0000', running: true, updatedAt: Date.now() }] }
        },
        async prompt(request) { prompts.push(request) },
      },
    },
    config: resolveConfig({ dataDir, drainTimeoutMs: 120, pollIntervalMs: 20, reportIntervalMs: 10_000 }),
    dataDir,
    log: quietLog,
    startWorker: async () => {
      workerCalls += 1
      return { via: 'test' }
    },
  })
  try {
    const result = manager.request({
      reason: 'test timeout',
      from: 'agent:0123abcd',
      excludeSessionIds: ['session-0123abcd-0000'],
      requestedBy: { sessionId: 'session-0123abcd-0000' },
    })
    assert.equal(result.ok, true)
    assert.equal(await waitFor(() => prompts.length === 1), true, 'the initiator was not notified')
    assert.match(prompts[0].content[0].text, /cancelled/)
    assert.match(prompts[0].content[0].text, /without killing anything/)
    assert.equal(workerCalls, 0)
    assert.equal(manager.pending, null)
    assert.equal(existsSync(join(dataDir, 'restart-intent.json')), false)
  } finally {
    manager.dispose()
  }
})

test('a failed worker outcome is reported and clears the intent', async () => {
  const dataDir = tempDir('dsh-restart-failure-')
  const prompts = []
  let scheduled = 0
  const manager = createRestartManager({
    ctx: {
      sessionController: {
        async list() { return { items: [] } },
        async prompt(request) { prompts.push(request) },
      },
    },
    config: resolveConfig({ dataDir, delayMs: 0, outcomeWaitMs: 4_000 }),
    dataDir,
    log: quietLog,
    startWorker: async () => {
      scheduled += 1
      return { via: 'test' }
    },
  })
  try {
    const result = manager.request({
      reason: 'test failure',
      from: 'agent:0123abcd',
      excludeSessionIds: ['session-0123abcd-0000'],
      requestedBy: { sessionId: 'session-0123abcd-0000' },
    })
    assert.equal(await waitFor(() => scheduled === 1), true)
    writeFileSync(join(dataDir, 'restart-outcome.json'), JSON.stringify({
      id: result.id,
      at: Date.now(),
      ok: false,
      error: 'boom',
    }))
    assert.equal(await waitFor(() => prompts.length === 1), true, 'the failed worker was not reported')
    assert.match(prompts[0].content[0].text, /boom/)
    assert.equal(manager.pending, null)
    assert.equal(existsSync(join(dataDir, 'restart-intent.json')), false)
  } finally {
    manager.dispose()
  }
})

test('the plugin installs dsh_restart on main conversations and skips subagents', async () => {
  const registrations = []
  const listeners = new Map()
  const toolsService = {}
  const makeAgent = (id, header) => ({
    id,
    session: { header },
    ctx: {
      inject(_deps, callback) {
        const scope = {
          tools: {
            register(definition) {
              registrations.push({ id, definition })
              return () => {}
            },
          },
        }
        const dispose = callback(scope)
        return { dispose }
      },
      get(name) {
        return name === 'tools' ? toolsService : undefined
      },
      on() {
        return () => {}
      },
    },
  })
  const main = makeAgent('session-aaaa1111-0000', { origin: undefined, delegationDepth: 0 })
  const sub = makeAgent('session-bbbb2222-0000', { origin: 'subagent' })
  const ctx = {
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    get(name) {
      if (name === 'agents') return { list: () => [main, sub] }
      return null
    },
  }
  const dispose = installAgentRestartTools({ ctx, manager: {}, config: {}, log: quietLog })
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, main.id)
  assert.equal(registrations[0].definition.name, 'dsh_restart')
  assert.equal(registrations[0].definition.output.schema.type, 'object')

  const created = listeners.get('agent/created') ?? []
  assert.equal(created.length, 1)
  const later = makeAgent('session-cccc3333-0000', { origin: undefined, delegationDepth: 0 })
  await created[0]({ agent: later })
  assert.equal(registrations.length, 2)
  assert.equal(registrations[1].id, later.id)
  await created[0]({ agent: makeAgent('session-dddd4444-0000', { origin: 'subagent' }) })
  assert.equal(registrations.length, 2)
  dispose()
})

test('the tool validates its reason and marks the caller as excluded', async () => {
  const requests = []
  const tool = createAgentRestartTool({
    restart: {
      request(options) {
        requests.push(options)
        return { ok: true, accepted: true, id: 'r1' }
      },
    },
    config: { delayMs: 12 },
  })
  assert.equal(tool.name, 'dsh_restart')
  const invalid = await tool.execute({ reason: 'x' }, { agent: { id: 'session-0123abcd-0000' } })
  assert.equal(invalid.accepted, false)
  const accepted = await tool.execute(
    { reason: 'load new code' },
    {
      agent: {
        id: 'session-0123abcd-0000',
        session: { header: { cwd: '/tmp/ws', agentPreset: 'standard' } },
      },
      concludeTurn() {},
    },
  )
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.pending, true)
  assert.deepEqual(requests[0].excludeSessionIds, ['session-0123abcd-0000'])
  assert.equal(requests[0].requestedBy.cwd, '/tmp/ws')
  assert.equal(requests[0].delayMs, 12)
  assert.equal(isRestartToolAgent({ origin: 'subagent' }), false)
  assert.equal(isRestartToolAgent({ origin: undefined, delegationDepth: 0 }), true)
})

test('the worker relaunches a replacement process and records success', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX process-group test')
    return
  }
  const dataDir = tempDir('dsh-restart-worker-')
  const marker = join(dataDir, 'marker.txt')
  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => {
    if (old.exitCode === null) {
      try { old.kill('SIGKILL') } catch { /* already gone */ }
    }
  })
  await new Promise((resolve, reject) => {
    old.once('spawn', resolve)
    old.once('error', reject)
  })
  const planFile = join(dataDir, 'restart-plan.json')
  const plan = {
    version: 1,
    id: 'worker-test',
    createdAt: Date.now(),
    delayMs: 0,
    supervisor: 'relaunch',
    restartCommand: '',
    launchdLabel: '',
    systemdUnit: '',
    systemdScope: 'auto',
    oldPid: old.pid,
    logFile: join(dataDir, 'restart.log'),
    relaunch: {
      execPath: process.execPath,
      argv: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`],
      cwd: dataDir,
    },
  }
  writeFileSync(planFile, JSON.stringify(plan))
  // Run the worker asynchronously: spawnSync would block this test's event
  // loop, so the waitFor() timer below could never observe the marker.
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerFile, dataDir, planFile], {
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('worker timed out'))
    }, 30_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (status) => {
      clearTimeout(timer)
      resolve({ status })
    })
  })
  assert.equal(result.status, 0)
  assert.equal(await waitFor(() => existsSync(marker), 5_000), true, 'the replacement never wrote its marker')
  const outcome = JSON.parse(readFileSync(join(dataDir, 'restart-outcome.json'), 'utf8'))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.method, 'relaunch')
  assert.ok(outcome.newPid > 0)
  assert.equal(readFileSync(marker, 'utf8'), 'ok')
})

test('the worker records a failed custom command and leaves the old process alone', async () => {
  const dataDir = tempDir('dsh-restart-worker-fail-')
  const planFile = join(dataDir, 'restart-plan.json')
  const plan = {
    version: 1,
    id: 'worker-fail',
    createdAt: Date.now(),
    delayMs: 0,
    supervisor: 'command',
    restartCommand: 'exit 7',
    launchdLabel: '',
    systemdUnit: '',
    systemdScope: 'auto',
    oldPid: process.pid,
    logFile: join(dataDir, 'restart.log'),
    relaunch: { execPath: process.execPath, argv: ['-e', ''], cwd: dataDir },
  }
  writeFileSync(planFile, JSON.stringify(plan))
  const result = spawnSync(process.execPath, [workerFile, dataDir, planFile], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(result.status, 0, result.stderr)
  const outcome = JSON.parse(readFileSync(join(dataDir, 'restart-outcome.json'), 'utf8'))
  assert.equal(outcome.ok, false)
  assert.equal(outcome.method, 'command')
  assert.match(outcome.error, /Command failed/)
})

test('the launchd submit wraps the Electron binary with ELECTRON_RUN_AS_NODE', () => {
  const common = {
    label: 'dsh-restart-restart-1-2',
    logFile: '/tmp/restart.log',
    execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    workerFile: '/p/lib/restart-worker.mjs',
    dataDir: '/tmp/d',
    planFile: '/tmp/d/plan.json',
  }
  // Packaged Electron DSH: the submitted command must set the flag, or Electron
  // starts as a GUI app and never runs the worker. This holds even when the
  // caller (a Desktop host) already has ELECTRON_RUN_AS_NODE=1, because
  // launchctl submit does not inherit the caller's environment.
  assert.deepEqual(launchdSubmitArgs({ ...common, electron: true }), [
    'submit', '-l', 'dsh-restart-restart-1-2', '-o', '/tmp/restart.log', '-e', '/tmp/restart.log', '--',
    '/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', common.execPath,
    common.workerFile, common.dataDir, common.planFile, common.label,
  ])
  // Plain node (not Electron): no env wrapper.
  assert.deepEqual(launchdSubmitArgs({ ...common, electron: false }), [
    'submit', '-l', 'dsh-restart-restart-1-2', '-o', '/tmp/restart.log', '-e', '/tmp/restart.log', '--',
    common.execPath,
    common.workerFile, common.dataDir, common.planFile, common.label,
  ])
})

test('a packaged Desktop host plan restarts the whole application', () => {
  const desktopPlan = {
    relaunch: {
      execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      argv: [
        '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',
        '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh',
        '/Users/x/.dsh/profiles/desktop',
      ],
      cwd: '/Users/x/.dsh/profiles/desktop',
    },
  }
  assert.equal(isDesktopHostPlan(desktopPlan), true)
  assert.equal(isDesktopHostPlan({ relaunch: { argv: ['/p/lib/restart-worker.mjs'] } }), false)
  assert.equal(isDesktopHostPlan({}), false)
  assert.equal(isDesktopHostPlan(null), false)
  assert.equal(describeMethod({ method: 'desktop' }), 'restarting the Desktop application')
})

test('the Desktop reopen environment drops the worker Electron flag', () => {
  const env = desktopOpenEnvironment({
    ELECTRON_RUN_AS_NODE: '1',
    XPC_SERVICE_NAME: 'dsh-restart-restart-1-2',
    PATH: '/usr/bin:/bin',
    DSH_HOME: '/home/x/.dsh',
  })
  assert.equal('ELECTRON_RUN_AS_NODE' in env, false)
  assert.equal('XPC_SERVICE_NAME' in env, false)
  assert.equal(env.PATH, '/usr/bin:/bin')
  assert.equal(env.DSH_HOME, '/home/x/.dsh')
  // The source object is not mutated.
  const source = { ELECTRON_RUN_AS_NODE: '1' }
  desktopOpenEnvironment(source)
  assert.equal(source.ELECTRON_RUN_AS_NODE, '1')
})
