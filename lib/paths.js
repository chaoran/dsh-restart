/**
 * Path and tiny-file helpers. Runtime state stays outside the shared workspace
 * and outside the plugin checkout: by default in `$DSH_HOME/dsh-restart`.
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function plain(value) {
  return String(value ?? '').trim()
}

/** Expand a leading `~/` or `~` without depending on a shell. */
export function expandHome(value, home = homedir()) {
  const text = plain(value)
  if (text === '~') return home
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(home, text.slice(2))
  return text
}

/**
 * The plugin's state directory. `DSH_RESTART_DATA_DIR` wins, then the row's
 * `dataDir`, then `$DSH_HOME/dsh-restart` (DSH_HOME defaults to ~/.dsh).
 */
export function resolveDataDir(configured, env = process.env) {
  const explicit = plain(configured) || plain(env.DSH_RESTART_DATA_DIR)
  if (explicit !== '') return resolve(expandHome(explicit))
  const home = plain(env.DSH_HOME) || join(homedir(), '.dsh')
  return resolve(home, 'dsh-restart')
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true })
  return path
}

export function fileExists(path) {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

/** Read JSON state; a corrupt file is moved aside so it cannot break startup. */
export function readJsonState(file, fallback = null, { onCorrupt } = {}) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return fallback
    const aside = `${file}.corrupt-${Date.now()}`
    try {
      renameSync(file, aside)
    } catch {
      // Keep going: the caller still gets a usable fallback.
    }
    onCorrupt?.(error, aside)
    return fallback
  }
}

/** Atomically write JSON, optionally with a fixed file mode. */
export function writeJsonAtomic(file, value, { mode } = {}) {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: mode ?? 0o644 })
  if (mode !== undefined) chmodSync(tmp, mode)
  renameSync(tmp, file)
  if (mode !== undefined) chmodSync(file, mode)
  return file
}

/** Append one line to a log file, best effort (never throws). */
export function appendLine(file, line) {
  try {
    ensureDir(dirname(file))
    appendFileSync(file, `${line}\n`, { mode: 0o600 })
  } catch {
    // Logging must never take DSH down.
  }
}

/** One-line, timestamped log entry. Secrets must never reach this function. */
export function formatLog(scope, message) {
  return `${new Date().toISOString()} [${scope}] ${message}`
}
