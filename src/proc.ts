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


export function startProcess(
  name: string,
  command: string,
  args: string[],
  opts: SpawnOptions & { logName?: string } = {}
): ChildProcess {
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
  env.NODE_OPTIONS = '--max-old-space-size=768'
  // Log to a file fd (not a pipe to this process). On official Live, acdes
  // restarts the adapter on page reload; children must survive parent exit
  // in the same unshare-net sandbox so the next adapter can attach.
  const logFd = openSync(logPath, 'a')
  try {
    const proc = spawn(command, args, {
      ...opts,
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
    })
    children.push({ name, proc })
    console.log(`[huly] started ${name} pid=${proc.pid}`)
    return proc
  } finally {
    closeSync(logFd)
  }
}

export function stopAll(signal: NodeJS.Signals = 'SIGTERM'): void {
  for (const { name, proc } of children.slice()) {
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
  for (const c of children.slice()) {
    if (c.name !== name) continue
    if (c.proc.killed || c.proc.exitCode != null) continue
    try {
      c.proc.kill(signal)
    } catch {
      // ignore
    }
  }
}

// Keep a log directory path helper used by postgres unix dir etc.
export function ensureDir(path: string): string {
  mkdirSync(dirname(path) === path ? path : path, { recursive: true })
  mkdirSync(path, { recursive: true })
  return path
}
