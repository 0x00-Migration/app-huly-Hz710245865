import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { dataDir, projectDir } from './paths.ts'
import { unixProbe } from './ports.ts'
import { startProcess, stopOne } from './proc.ts'
import type { MinioPorts } from './minio.ts'
import type { ServicePorts } from './services.ts'

/** Shared across official acdes per-window netns. Do not use ACDE_APP_SOCKETS (may be per-run). */
export function stackSocketsDir(): string {
  const dir = join(dataDir(), 'stack-sockets')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function socketPathFor(name: string): string {
  return join(stackSocketsDir(), `${name}.sock`)
}

export type StackSockets = Record<string, string>

export const BRIDGE_SERVICES = [
  'postgres',
  'minio',
  'account',
  'transactor',
  'collaborator',
  'front',
  'stats',
  'rekoni',
  'kvs'
] as const

export type BridgeName = (typeof BRIDGE_SERVICES)[number]

function bridgeScript(): string {
  return join(projectDir(), 'scripts', 'tcp-unix-bridge.py')
}

function tcpPort(
  name: BridgeName,
  ports: ServicePorts,
  postgres: number,
  minio: MinioPorts
): number {
  if (name === 'postgres') return postgres
  if (name === 'minio') return minio.api
  return ports[name]
}

function childName(name: BridgeName): string {
  return `bridge-${name}`
}

export function currentSocketMap(): StackSockets {
  const out: StackSockets = {}
  for (const name of BRIDGE_SERVICES) {
    out[name] = socketPathFor(name)
  }
  return out
}

export function socketOpen(path: string | undefined, timeoutMs = 800): boolean {
  if (!path) return false
  const timeoutSec = Math.max(0.2, Math.min(5, timeoutMs / 1000))
  try {
    return unixProbe(path, timeoutSec).ok
  } catch {
    return false
  }
}

export async function ensureUnixBridges(
  ports: ServicePorts,
  postgres: number,
  minio: MinioPorts
): Promise<StackSockets> {
  const script = bridgeScript()
  if (!existsSync(script)) {
    throw new Error(`missing unix bridge script ${script}`)
  }
  const sockets = currentSocketMap()
  const missing: string[] = []
  for (const name of BRIDGE_SERVICES) {
    const path = sockets[name]
    const port = tcpPort(name, ports, postgres, minio)
    if (!port) continue
    if (socketOpen(path, 400)) {
      console.log('[huly] unix bridge already up', name, path)
      continue
    }
    let ok = false
    for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
      try {
        rmSync(path, { force: true })
      } catch {
        // ignore
      }
      stopOne(childName(name))
      startProcess(childName(name), 'python3', [script, 'unix', path, '127.0.0.1', String(port)], {
        logName: childName(name)
      })
      const deadline = Date.now() + 5_000
      ok = socketOpen(path, 200)
      while (!ok && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
        ok = socketOpen(path, 200)
      }
    }
    if (!ok) missing.push(`${name} (${path} -> 127.0.0.1:${port})`)
    else console.log('[huly] unix bridge listening', name, path)
  }
  if (missing.length) {
    throw new Error(`unix bridges failed to listen: ${missing.join(', ')}`)
  }
  return sockets
}

export function stopUnixBridges(): void {
  for (const name of BRIDGE_SERVICES) {
    stopOne(childName(name))
  }
}


type LocalShim = { port: number; proc: ReturnType<typeof spawn> }
const localShims = new Map<string, LocalShim>()

/** In this process's netns, listen on 127.0.0.1 and splice to a shared unix socket. */
export function localTcpPortForSocket(path: string): number {
  const hit = localShims.get(path)
  if (hit && hit.proc.exitCode == null && hit.proc.signalCode == null) return hit.port
  const script = bridgeScript()
  const proc = spawn('python3', [script, 'tcp', path], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    env: {
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1'
    }
  })
  proc.unref()
  const started = Date.now()
  // Read synchronously via a tiny spin on the first stdout chunk is awkward;
  // use a file the script also writes... we parse stdout with a sync wait below.
  const bufs: Buffer[] = []
  let text = ''
  const port = (() => {
    const deadline = Date.now() + 5000
    // Bun/node: we cannot easily sleep-sync wait for spawn stdio in all runtimes
    // without Atomics.wait. Use a SharedArrayBuffer sleep plus a busy poll
    // after attaching a data listener — the listener may already have fired.
    proc.stdout?.on('data', (c: Buffer) => {
      bufs.push(c)
      text += c.toString('utf8')
    })
    proc.stderr?.on('data', (c: Buffer) => {
      text += c.toString('utf8')
    })
    const spin = new Int32Array(new SharedArrayBuffer(4))
    while (Date.now() < deadline) {
      const m = /PORT (\d+)/.exec(text)
      if (m) return Number(m[1])
      if (proc.exitCode != null || proc.signalCode != null) break
      Atomics.wait(spin, 0, 0, 20)
    }
    const m = /PORT (\d+)/.exec(text)
    if (m) return Number(m[1])
    try {
      proc.kill('SIGTERM')
    } catch {
      // ignore
    }
    throw new Error(`local tcp shim for ${path} failed after ${Date.now() - started}ms: ${text.slice(-400)}`)
  })()
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`local tcp shim for ${path} returned a bad port`)
  }
  localShims.set(path, { port, proc })
  return port
}
