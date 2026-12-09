import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dataDir } from './paths.ts'

export type Child = {
  name: string
  proc: ChildProcess
}

const children: Child[] = []

export function listChildren(): Child[] {
  return children.slice()
}

export function logPathFor(name: string): string {
  return join(dataDir(), 'logs', `${name}.log`)
}

/** If a named child has exited (or vanished after exit), return an Error with the log tail. */
export function childExitError(name: string): Error | null {
  const c = children.find((x) => x.name === name)
  const alive = c && c.proc.exitCode == null && c.proc.signalCode == null
  if (alive) return null
  const code = c?.proc.exitCode
  const signal = c?.proc.signalCode
  const why =
    c == null
      ? `${name} is no longer running`
      : `${name} exited code=${code} signal=${signal}`
  return new Error(`${why}${logTailSuffix(name)}`)
}

/** Last lines of a child log, or empty if the file is missing. Useful when the process is still alive but not listening. */
export function logTailSuffix(name: string): string {
  const path = logPathFor(name)
  if (!existsSync(path)) return ''
  try {
    const raw = readFileSync(path, 'utf8')
    const tail = raw.trim().split(/\n/).slice(-40).join('\n').trim()
    return tail ? `\n--- ${name}.log ---\n${tail}` : ''
  } catch {
    return ''
  }
}


type StartOpts = SpawnOptions & {
  logName?: string
  /**
   * Restart the process with the same command/args/env when it exits on its
   * own (crash, OOM). Not restarted after stopOne/stopAll or during shutdown.
   */
  supervise?: boolean
}

/** Procs we stopped on purpose; their exit must not trigger a restart. */
const intentional = new WeakSet<ChildProcess>()
const restartState = new Map<string, { failures: number; timer: ReturnType<typeof setTimeout> | null }>()
let shuttingDown = false
const BACKOFF_MS = [1_000, 3_000, 10_000, 30_000, 60_000]
/** A run longer than this resets the backoff. */
const HEALTHY_RUN_MS = 120_000
/**
 * Exits sooner than this after the first start are startup failures (bad
 * config, port or lock conflict); those are reported by the caller's wait
 * (childExitError), not retried here.
 */
const MIN_FIRST_RUN_MS = 10_000

export function setShuttingDown(): void {
  shuttingDown = true
  for (const s of restartState.values()) if (s.timer) clearTimeout(s.timer)
}

function cancelRestart(name: string): void {
  const s = restartState.get(name)
  if (s?.timer) {
    clearTimeout(s.timer)
    s.timer = null
  }
}

export function startProcess(
  name: string,
  command: string,
  args: string[],
  opts: StartOpts = {}
): ChildProcess {
  cancelRestart(name)
  const startedAt = Date.now()
  const logDir = join(dataDir(), 'logs')
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, `${opts.logName ?? name}.log`)
  if (logPath.includes('..')) throw new Error('bad log path')
  const cwd = opts.cwd ?? join(dataDir(), 'run', name)
  mkdirSync(cwd as string, { recursive: true })
  const env: NodeJS.ProcessEnv = {}
  const src = opts.env ?? process.env
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined) env[k] = v
  }
  // Child services must not inherit the backend listen hook (acde-listen.js
  // via NODE_OPTIONS / BUN_OPTIONS). They bind real 127.0.0.1 TCP in the
  // sandbox netns; the hook would rewrite listen() to AF_UNIX instead.
  delete env.NODE_OPTIONS
  delete env.BUN_OPTIONS
  // Official Dopame Live sets HTTP_PROXY/ALL_PROXY and NODE_USE_ENV_PROXY;
  // the system proxy refuses loopback. Child services must talk to
  // 127.0.0.1 (PostgreSQL, MinIO, each other) on a raw TCP socket.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (
      upper === 'HTTP_PROXY' ||
      upper === 'HTTPS_PROXY' ||
      upper === 'ALL_PROXY' ||
      upper === 'NODE_USE_ENV_PROXY'
    ) {
      delete env[key]
    }
  }
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.no_proxy = env.NO_PROXY
  // Clean options only — do not put the listen hook back.
  //
  // Thread budget: acdes allows 256 tasks (processes + threads) per app, and
  // the platform's localPorts forwarder can break when the app is near that
  // limit. By default every Node service starts one V8 worker per CPU plus 4
  // libuv threads, Go (MinIO) and tokio (hulykvs) one per CPU. With ~9 Node
  // services on an 8-vCPU machine that alone is ~150 threads. Cap them.
  env.NODE_OPTIONS = '--max-old-space-size=768 --v8-pool-size=2'
  if (!env.UV_THREADPOOL_SIZE) env.UV_THREADPOOL_SIZE = '2'
  if (!env.GOMAXPROCS) env.GOMAXPROCS = '2'
  if (!env.TOKIO_WORKER_THREADS) env.TOKIO_WORKER_THREADS = '2'
  // Log to a file fd (not a pipe to this process). On official Live, acdes
  // restarts the adapter on page reload; children must survive parent exit
  // in the same unshare-net sandbox so the next adapter can attach.
  const logFd = openSync(logPath, 'a')
  try {
    const { supervise, logName: _logName, ...spawnOpts } = opts
    const proc = spawn(command, args, {
      ...spawnOpts,
      cwd,
      env,
      stdio: ['ignore', logFd, logFd],
      detached: true
    })
    proc.unref()
    proc.on('exit', (code, signal) => {
      try {
        const line = `\n[${new Date().toISOString()}] ${name} exited code=${code} signal=${signal}\n`
        const fd = openSync(logPath, 'a')
        try {
          writeSync(fd, line)
        } finally {
          closeSync(fd)
        }
      } catch {
        // ignore
      }
      const i = children.findIndex((c) => c.proc === proc)
      if (i >= 0) children.splice(i, 1)
      if (!supervise || shuttingDown || intentional.has(proc)) return
      if (!restartState.has(name) && Date.now() - startedAt < MIN_FIRST_RUN_MS) return
      // Another instance with this name already took over (explicit restart).
      if (children.some((c) => c.name === name && c.proc.exitCode == null && c.proc.signalCode == null)) return
      const s = restartState.get(name) ?? { failures: 0, timer: null }
      if (Date.now() - startedAt > HEALTHY_RUN_MS) s.failures = 0
      const delay = BACKOFF_MS[Math.min(s.failures, BACKOFF_MS.length - 1)]
      s.failures++
      if (s.timer) clearTimeout(s.timer)
      console.error(`[huly] ${name} exited (code=${code} signal=${signal}); restarting in ${delay}ms`)
      s.timer = setTimeout(() => {
        s.timer = null
        if (shuttingDown) return
        try {
          startProcess(name, command, args, opts)
        } catch (err) {
          console.error(`[huly] restarting ${name} failed`, err)
        }
      }, delay)
      restartState.set(name, s)
    })
    children.push({ name, proc })
    console.log(`[huly] started ${name} pid=${proc.pid}`)
    return proc
  } finally {
    closeSync(logFd)
  }
}

export function stopAll(signal: NodeJS.Signals = 'SIGTERM'): void {
  for (const name of restartState.keys()) cancelRestart(name)
  for (const { name, proc } of children.slice()) {
    intentional.add(proc)
    if (proc.killed || proc.exitCode != null) continue
    console.log(`[huly] stopping ${name}`)
    try {
      proc.kill(signal)
    } catch {
      // ignore
    }
  }
}

export function stopOne(name: string, signal: NodeJS.Signals = 'SIGTERM'): void {
  cancelRestart(name)
  for (const c of children.slice()) {
    if (c.name !== name) continue
    intentional.add(c.proc)
    if (c.proc.killed || c.proc.exitCode != null) continue
    try {
      c.proc.kill(signal)
    } catch {
      // ignore
    }
  }
}

/** Mark a child (by pid) as stopped on purpose, e.g. before signalling it directly. */
export function markIntentional(pid: number): void {
  for (const c of children) if (c.proc.pid === pid) intentional.add(c.proc)
}

/** True if a supervised child with this name crashed and a restart is scheduled. */
export function restartPending(name: string): boolean {
  return !!restartState.get(name)?.timer
}

/** True if a child with this name is currently running. */
export function childRunning(name: string): boolean {
  return children.some((c) => c.name === name && c.proc.exitCode == null && c.proc.signalCode == null)
}

// Keep a log directory path helper used by postgres unix dir etc.
export function ensureDir(path: string): string {
  mkdirSync(dirname(path) === path ? path : path, { recursive: true })
  mkdirSync(path, { recursive: true })
  return path
}
