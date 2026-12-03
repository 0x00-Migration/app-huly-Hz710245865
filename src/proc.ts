import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createWriteStream, mkdirSync } from 'node:fs'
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
  const out = createWriteStream(logPath, { flags: 'a' })
  const cwd = opts.cwd ?? join(dataDir(), 'run', name)
  mkdirSync(cwd as string, { recursive: true })
  const env: NodeJS.ProcessEnv = {}
  const src = opts.env ?? process.env
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined) env[k] = v
  }
  const proc = spawn(command, args, {
    ...opts,
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false
  })
  proc.stdout?.on('data', (buf) => out.write(buf))
  proc.stderr?.on('data', (buf) => out.write(buf))
  proc.on('exit', (code, signal) => {
    out.write(`\n[${new Date().toISOString()}] ${name} exited code=${code} signal=${signal}\n`)
    out.end()
    const i = children.findIndex((c) => c.proc === proc)
    if (i >= 0) children.splice(i, 1)
  })
  children.push({ name, proc })
  console.log(`[huly] started ${name} pid=${proc.pid}`)
  return proc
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
