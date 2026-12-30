# dsh-restart

一个独立的 DeepSeek Harness `dsh_restart` 工具。它会等其它正在运行的会话结束，用当前环境可用的方式重启 DSH，并在重启完成后通知发起这次重启的会话。

不依赖飞书，不联网，没有第三方依赖。有 systemd / launchd 时优先使用，没有也能工作。

[English](README.md)

## 安装

```sh
dsh plugin --profile <profile> add github:chaoran/dsh-restart
```

也可以安装本地目录：

```sh
dsh plugin --profile <profile> add /path/to/dsh_restart
```

安装后会新增一个插件行 `dsh-restart`。新安装的 bundle 可以通过 HMR 加载；工具会安装到当前和以后的主会话上，子代理看不到它。

## 使用

在主会话里让助手重启 DSH，例如：

> 重启 DSH，让新代码生效。

模型会调用 `dsh_restart`，并带上简短的 `reason`。之后：

1. 工具立即返回。发起重启的会话不参与等待，它会被打断。
2. 等待这个 DSH 进程里其它所有运行中的会话，包括主会话和子代理。
3. 它们都空闲后，一个脱离的 worker 重启 DSH。
4. 新进程启动后，会往发起重启的会话里排入一条系统消息，让对话继续原来的工作。

如果已有重启在等待，另一个会话再请求时会加入同一次重启。没有 force：如果等待超过 `drainTimeoutMs`（默认 8 小时），本次重启取消，不会杀掉任何会话。

这个工具只对主会话可见。它不是热重载代码的命令，也不会在其它会话空闲前打断它们。

## 重启方式

worker 先读**这个 DSH 是怎么被启动的**，再把 DSH 进程及其祖先进程与服务管理器的记录对照：

- macOS：进程环境里的 `XPC_SERVICE_NAME`（启动它的 launchd 任务），再用 `launchctl list` 对照祖先 pid，并用 `launchctl print` 的任务描述确认。`0` 这类占位值会被忽略。
- Linux：`SYSTEMD_EXEC_PID` / `INVOCATION_ID`、自己的 `/proc/<pid>/cgroup`，其次看包装器（`npm start`、`npx dsh`）的 cgroup 和祖先进程所在的 systemd unit。

`supervisor: auto`（默认）时，worker 按以下顺序选择：

| 顺序 | 方式 | 条件 |
| --- | --- | --- |
| 1 | `restartCommand` | 配置了自定义 shell 命令。 |
| 2 | launchd | macOS，且配置或自动识别到了 DSH 的 launchd 任务。执行 `launchctl kickstart -k gui/<uid>/<label>`。 |
| 3 | systemd | Linux，且配置或自动识别到了 DSH 的 service。执行 `systemctl [--user] restart <unit>`。 |
| 4 | relaunch | 没有任何证据表明 DSH 由服务管理器托管。停掉旧进程，用相同的 Node 可执行文件、argv、工作目录和环境重新启动。 |
| 5 | Desktop | DSH 进程是打包版 Desktop 应用的 host（`dsh-desktop-host`）。worker 停掉 Desktop 主进程和 host，然后重新打开 app bundle。Desktop host 不能由自己 relaunch：它的 IPC 父进程负责提供启动凭据和一个随机端口。 |

**被服务管理器托管的进程不会走 relaunch。** 如果 DSH 确实由 launchd / systemd 托管、但没能确定 label 或 unit，这次重启会被拒绝，并告诉发起会话看到了哪些 label / unit、该设置哪个配置项——而不是留下一个死掉的 unit，或者再起一个实例。

relaunch 兜底可以让 DSH 继续运行，但新的 `dsh web` 会打印新的访问 URL。它的 stdout/stderr 会写到 `<dataDir>/restart.log`，在那里面找新的 `dsh web: http…` 行。如果 DSH 是由 launchd / systemd 的包装脚本启动的，建议显式设置 `launchdLabel` 或 `systemdUnit`，让进程管理器来重启。

## 配置

在 profile 的 `cordis.patch.yml` 中添加覆盖项：

```yaml
- id: dsh-restart
  name: "@chaoran/dsh-restart"
  config:
    # supervisor: auto | command | launchd | systemd | relaunch
    supervisor: auto
    # macOS 的 launchd 任务名。用包装脚本启动 DSH 时建议显式设置。
    launchdLabel: ai.deepseek.dshweb
    # Linux 的 systemd 服务名。通常可以从 /proc/<pid>/cgroup 自动识别。
    systemdUnit: dsh-web.service
```

常用选项：

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 设为 `false` 可保留安装但不启用。 |
| `supervisor` | `auto` | 选择重启方式，或强制 `command` / `launchd` / `systemd` / `relaunch`。 |
| `restartCommand` | `""` | 自定义重启命令。在 `auto` 里最先尝试。 |
| `launchdLabel` | `""` | launchd 任务名。为空时依次取 `XPC_SERVICE_NAME`、DSH 进程或其祖先进程所属的任务。 |
| `systemdUnit` | `""` | systemd 服务名。为空时依次从启动环境、DSH 自己的 cgroup、包装器（`npm`、`npx`）的 cgroup 中取。 |
| `systemdScope` | `auto` | `user`、`system` 或 `auto`（按 cgroup 判断）。 |
| `drainTimeoutMs` | `28800000`（8 小时） | 等待其它会话的最长时间，超时则取消。 |
| `delayMs` | `3000` | 排空完成到真正重启之间的等待，让日志和状态落盘。 |
| `dataDir` | `$DSH_HOME/dsh-restart` | 状态和日志目录。`DSH_RESTART_DATA_DIR` 可覆盖。 |
| `pollIntervalMs` | `2000` | 排空时检查会话列表的间隔。 |
| `reportIntervalMs` | `120000` | 仍在等待时，多久记录一次运行中的会话。 |
| `intentMaxAgeMs` | `900000` | 上一次进程留下的重启意图有效多久。 |
| `outcomeWaitMs` | `120000` | 旧进程还活着时，观察 worker 失败结果多久。 |

数据目录里的文件：

- `restart-intent.json` — 杀进程前写入，下一个进程据此通知发起会话。
- `restart-plan.json` — worker 使用的 argv / 工作目录和重启方式。
- `restart-outcome.json` — worker 的成功或失败结果。
- `restart.log` — worker 日志；relaunch 兜底时也包含新 DSH 进程的输出。

## 注意与限制

- 重启前，除了发起重启的会话，这个 DSH 进程里的所有会话都必须空闲；子代理也算。
- 不要同时启用另一个 `dsh_restart` 注册。例如旧的 `@local/dsh-admin` 有自带的 `agentRestartTool`，使用本插件前请把它关掉，或者关掉本插件。
- 自动识别比较保守：不会把 Terminal.app 或无关的 launchd 任务当成 DSH 服务，会忽略 `0` 这类占位 label，也不会对任何由服务管理器托管的进程执行 relaunch。用自定义包装脚本启动时，请显式设置 label 或 unit。
- relaunch 计划文件里带有 DSH 的环境变量（文件权限 `0600`，位于工作区之外），因为此时没有服务管理器为替换进程提供环境。不要把数据目录的权限放宽。
- `restartCommand` 是受信任的本地配置，不会在沙箱里执行。请不要让不可信的人修改 profile。
- 插件不连接聊天服务，只会向发起重启的会话发送重启完成通知。
- 已在 macOS 上用 DSH 0.4.0-rc.2 和 0.2.2-rc.5 测试（清单里的 `engines.dsh` 为 `^0.2.2-rc.5 || ^0.4.0-rc.2`）；Linux 的 systemd 识别有单元测试；Windows 不在测试范围内。

## 开发

没有运行时依赖，也没有构建步骤。

```sh
npm test
```

## 许可证

MIT
