# dsh-restart

A standalone `dsh_restart` tool for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It gracefully waits for other running conversations, restarts DSH through the process manager that is actually available, and tells the conversation that asked for the restart when the service is back.

No Feishu, no network, and no third-party dependencies. systemd and launchd are used when present, but neither is required.

[中文说明](README.zh.md)

## Install

```sh
dsh plugin --profile <profile> add github:chaoran/dsh-restart
```

Or install a local checkout:

```sh
dsh plugin --profile <profile> add /path/to/dsh_restart
```

The bundle adds one plugin row, `dsh-restart`. A newly installed bundle can load through HMR; the tool is installed on main conversations, current and future. Subagents never see it.

## Use

Ask the assistant in a main conversation to restart DSH, for example:

> Restart DSH so the new code is loaded.

The model calls `dsh_restart` with a short `reason`. What happens then:

1. The tool returns immediately. The current conversation is excluded from the drain and will be interrupted.
2. Every other running conversation in this DSH process — main conversations and subagents — is waited for.
3. When they are idle, a detached worker restarts DSH.
4. When the new process starts, it queues a system message back into the conversation that requested the restart, so that conversation can continue.

If another conversation requests a restart while one is pending, it joins the same restart. There is no force option: if the drain reaches `drainTimeoutMs` (8 hours by default), the restart is cancelled and no conversation is killed.

The tool is available only to main conversations. It is not a code-reload command, and it never interrupts other conversations before they go idle.

## How DSH is restarted

The worker first reads **how this DSH was started**, then compares the DSH process and its ancestors with the service manager's own records:

- macOS: `XPC_SERVICE_NAME` from the process environment (the launchd job that started it), then `launchctl list` matched against the ancestor pids and the job's `launchctl print` description. Placeholders such as `0` are ignored.
- Linux: `SYSTEMD_EXEC_PID` / `INVOCATION_ID`, the process's own `/proc/<pid>/cgroup`, then the wrapper's cgroup (`npm start`, `npx dsh`) and the systemd unit of the ancestor process.

With `supervisor: auto` (the default), the worker then tries these in order:

| Order | Method | When |
| --- | --- | --- |
| 1 | `restartCommand` | You configured a shell command. |
| 2 | launchd | macOS, and a DSH launchd job was configured or detected. Runs `launchctl kickstart -k gui/<uid>/<label>`. |
| 3 | systemd | Linux, and a DSH service unit was configured or detected. Runs `systemctl [--user] restart <unit>`. |
| 4 | relaunch | Nothing shows a service manager owns the process. The worker stops the old process and starts the same Node executable with the same argv, working directory and environment. |
| 5 | Desktop | The DSH process is the host of the packaged Desktop app (`dsh-desktop-host`). The worker stops the Desktop main process and the host, then reopens the app bundle. A Desktop host cannot be relaunched by itself: its IPC parent supplies a startup credential and a random port. |

**Relaunch is never used on a supervised process.** If a service manager owns DSH but its label or unit could not be determined, the restart is refused and the conversation that asked is told which labels or units were seen and which option to set — instead of leaving a dead unit or a second instance behind.

The relaunch fallback keeps DSH running, but a new `dsh web` process prints a new access URL. Its stdout/stderr go to `<dataDir>/restart.log`; look there for the fresh `dsh web: http…` line. If you run DSH under a wrapper that launchd or systemd owns, set `launchdLabel` or `systemdUnit` so the supervisor restarts it instead.

## Configuration

Add an override to your profile's `cordis.patch.yml`:

```yaml
- id: dsh-restart
  name: "@chaoran/dsh-restart"
  config:
    # supervisor: auto | command | launchd | systemd | relaunch
    supervisor: auto
    # macOS launchd job label. Recommended when a wrapper script starts DSH.
    launchdLabel: ai.deepseek.dshweb
    # Linux systemd service name. Usually detected from /proc/<pid>/cgroup.
    systemdUnit: dsh-web.service
```

Common options:

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set to `false` to keep the bundle installed but inactive. |
| `supervisor` | `auto` | Pick the restart method, or force one of `command`, `launchd`, `systemd`, `relaunch`. |
| `restartCommand` | `""` | A shell command that owns the restart. Used first in `auto`. |
| `launchdLabel` | `""` | The launchd job label. When empty, it is taken from `XPC_SERVICE_NAME`, then from the job of the DSH process or an ancestor. |
| `systemdUnit` | `""` | The systemd service unit. When empty, it is taken from the start environment, DSH's cgroup, or the cgroup of a wrapper (`npm`, `npx`). |
| `systemdScope` | `auto` | `user`, `system`, or `auto` (based on the cgroup). |
| `drainTimeoutMs` | `28800000` (8 h) | Maximum time to wait for other conversations before cancelling. |
| `delayMs` | `3000` | Time between the drain finishing and the restart, so logs and state can flush. |
| `dataDir` | `$DSH_HOME/dsh-restart` | Where state and logs are written. `DSH_RESTART_DATA_DIR` overrides it. |
| `pollIntervalMs` | `2000` | How often the drain checks the session list. |
| `reportIntervalMs` | `120000` | How often a still-waiting restart logs the running conversations. |
| `intentMaxAgeMs` | `900000` | How long a restart intent from the previous process stays valid. |
| `outcomeWaitMs` | `120000` | How long a surviving process watches for a failed worker outcome. |

Runtime files under the data directory:

- `restart-intent.json` — written just before the kill; the next process uses it to notify the initiators.
- `restart-plan.json` — the captured argv/cwd and restart method for the worker.
- `restart-outcome.json` — the worker's success or failure verdict.
- `restart.log` — worker log and, for the relaunch fallback, the new DSH process output.

## Notes and limits

- Everyone in this DSH process except the requesting conversation must be idle before a restart. Subagents count; the requesting conversation does not.
- Do not enable another `dsh_restart` registration at the same time. For example, the older `@local/dsh-admin` bundle has its own `agentRestartTool`; turn that off before using this plugin, or turn this plugin off.
- Auto-detection is deliberately conservative: it refuses to treat Terminal.app or another unrelated launchd job as the DSH service, ignores placeholder labels such as `0`, and refuses to relaunch any process that a service manager owns. If DSH runs under a custom wrapper, set the label or unit explicitly.
- The relaunch plan contains DSH's environment (file mode `0600`, outside the workspace) because no supervisor is present to supply it to the replacement process. Do not lower the permissions of the data directory.
- `restartCommand` is trusted local configuration and is executed without a sandbox. Only the owner of the profile should edit it.
- The plugin never contacts a chat service and never sends prompts except the after-restart notification to the requesting session.
- Tested with DSH 0.4.0-rc.2 and 0.2.2-rc.5 on macOS (the manifest’s `engines.dsh` is `^0.2.2-rc.5 || ^0.4.0-rc.2`). Linux systemd detection is unit-tested; Windows is not covered by the test suite.

## Development

The package has no runtime dependencies and no build step.

```sh
npm test
```

## License

MIT
