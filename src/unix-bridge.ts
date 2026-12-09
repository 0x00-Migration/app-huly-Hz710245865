import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { dataDir, projectDir } from './paths.ts'
import { probeMany } from './probe.ts'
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

/**
 * Export every bundled listener as a shared AF_UNIX socket in the data dir.
 *
 * `force` (new owner after a claim): always start fresh bridges. Bridges left
 * by a previous owner may still be alive in another window's sandbox and point
 * at that sandbox's (dead or stale) ports; unlinking the path detaches them.
 * Without `force`, a bridge is kept only if a connect through it is not closed
 * at once (i.e. the service behind it answers).
 */
export async function ensureUnixBridges(
  ports: ServicePorts,
  postgres: number,
  minio: MinioPorts,
  opts: { force?: boolean } = {}
): Promise<StackSockets> {
  const script = bridgeScript()
  if (!existsSync(script)) {
    throw new Error(`missing unix bridge script ${script}`)
  }
  const sockets = currentSocketMap()
  const names = BRIDGE_SERVICES.filter((name) => tcpPort(name, ports, postgres, minio) > 0)
  const current = opts.force
    ? names.map(() => ({ ok: false, error: 'forced' }))
    : await probeMany(names.map((name) => ({ kind: 'unix', path: sockets[name], eof: true }) as const))
  const missing: string[] = []
  await Promise.all(
    names.map(async (name, i) => {
      const path = sockets[name]
      const port = tcpPort(name, ports, postgres, minio)
      if (current[i].ok) {
        console.log('[huly] unix bridge already up', name, path)
        return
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
          logName: childName(name),
          supervise: true
        })
        const deadline = Date.now() + 5_000
        while (!ok && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100))
          ok = (await probeMany([{ kind: 'unix', path }], 0.5))[0].ok
        }
      }
      if (!ok) missing.push(`${name} (${path} -> 127.0.0.1:${port})`)
      else console.log('[huly] unix bridge listening', name, path)
    })
  )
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
const pendingShims = new Map<string, Promise<number>>()

const SHIM_TIMEOUT_MS = 10_000

/**
 * In this process's netns, listen on 127.0.0.1 and splice to a shared unix socket.
 *
 * Async on purpose: the python shim reports "PORT <n>" on stdout, and stdout
 * 'data' events only fire when the event loop runs. A synchronous wait
 * (Atomics.wait) never sees them and always timed out after 5s, which threw
 * out of the WebSocket upgrade and crashed the adapter.
 */
export function localTcpPortForSocket(path: string): Promise<number> {
  const hit = localShims.get(path)
  if (hit && hit.proc.exitCode == null && hit.proc.signalCode == null) return Promise.resolve(hit.port)
  const pending = pendingShims.get(path)
  if (pending) return pending
  const promise = spawnShim(path).finally(() => pendingShims.delete(path))
  pendingShims.set(path, promise)
  return promise
}

function spawnShim(path: string): Promise<number> {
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
  return new Promise<number>((resolve, reject) => {
    let text = ''
    let done = false
    const finish = (err: Error | null, port?: number) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) {
        try {
          proc.kill('SIGTERM')
        } catch {
          // ignore
        }
        reject(err)
        return
      }
      localShims.set(path, { port: port!, proc })
      proc.once('exit', () => {
        if (localShims.get(path)?.proc === proc) localShims.delete(path)
      })
      resolve(port!)
    }
    const onText = (c: Buffer) => {
      text += c.toString('utf8')
      const m = /PORT (\d+)/.exec(text)
      if (!m) return
      const port = Number(m[1])
      if (!Number.isInteger(port) || port <= 0) {
        finish(new Error(`local tcp shim for ${path} returned a bad port`))
        return
      }
      finish(null, port)
    }
    proc.stdout?.on('data', onText)
    proc.stderr?.on('data', (c: Buffer) => {
      text += c.toString('utf8')
    })
    proc.once('error', (err) => finish(new Error(`local tcp shim for ${path} failed to spawn: ${err.message}`)))
    proc.once('exit', (code, signal) =>
      finish(new Error(`local tcp shim for ${path} exited code=${code} signal=${signal}: ${text.slice(-400)}`))
    )
    const timer = setTimeout(
      () => finish(new Error(`local tcp shim for ${path} failed after ${Date.now() - started}ms: ${text.slice(-400)}`)),
      SHIM_TIMEOUT_MS
    )
  })
}
