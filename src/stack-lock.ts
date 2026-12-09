import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tcpProbe, unixProbe } from './ports.ts'
import { dataDir } from './paths.ts'
import type { MinioPorts } from './minio.ts'
import type { ServicePorts } from './services.ts'

export type StackState = {
  version: 1
  status: 'starting' | 'ready'
  ownerPid: number
  members: number[]
  ports: ServicePorts
  minio: MinioPorts
  postgres: number
  fulltextStarted: boolean
  servicePids: Record<string, number>
  startedAt: string
  /** Shared AF_UNIX sockets in the app data dir (cross-netns). */
  sockets?: Record<string, string>
  /** Redpanda address the queue services (transactor, workspace) were started with, and whether it was reachable then. */
  queue?: { broker: string; ok: boolean }
}

export function statePath(): string {
  return join(dataDir(), 'stack-state.json')
}

export function lockDirPath(): string {
  return join(dataDir(), 'stack.lock')
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function lockPidPath(): string {
  return join(lockDirPath(), 'pid')
}

function readLockPid(): number | null {
  const path = lockPidPath()
  if (!existsSync(path)) return null
  const n = Number(readFileSync(path, 'utf8').trim())
  return Number.isInteger(n) ? n : null
}

function sleepSync(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(buf, 0, 0, ms)
}

export function acquireMutex(timeoutMs = 8_000): boolean {
  const dir = lockDirPath()
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      mkdirSync(dir)
      writeFileSync(lockPidPath(), String(process.pid))
      return true
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : ''
      if (code !== 'EEXIST') throw err
      const holder = readLockPid()
      if (holder == null || !isPidAlive(holder)) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          // retry
        }
        continue
      }
      sleepSync(50)
    }
  }
  return false
}

export function releaseMutex(): void {
  const holder = readLockPid()
  if (holder != null && holder !== process.pid && isPidAlive(holder)) return
  try {
    rmSync(lockDirPath(), { recursive: true, force: true })
  } catch {
    // ignore
  }
}

export function readState(): StackState | null {
  const path = statePath()
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as StackState
    if (raw && raw.version === 1 && raw.ports && raw.minio && typeof raw.postgres === 'number') {
      if (!raw.servicePids) raw.servicePids = {}
      if (!Array.isArray(raw.members)) raw.members = []
      return raw
    }
  } catch {
    // ignore unreadable state
  }
  return null
}

export function writeState(state: StackState): void {
  const path = statePath()
  const tmp = path + '.tmp'
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
  renameSync(tmp, path)
}

export function removeState(): void {
  try {
    rmSync(statePath(), { force: true })
  } catch {
    // ignore
  }
}

export function pruneMembers(state: StackState): StackState {
  const members = [...new Set(state.members.filter(isPidAlive))]
  const ownerPid = isPidAlive(state.ownerPid) ? state.ownerPid : members[0] ?? 0
  return { ...state, members, ownerPid }
}

export function tcpOpen(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  if (!port) return Promise.resolve(false)
  const timeoutSec = Math.max(0.2, Math.min(5, timeoutMs / 1000))
  try {
    return Promise.resolve(tcpProbe(host, port, timeoutSec).ok)
  } catch {
    return Promise.resolve(false)
  }
}

export type CoreProbeName =
  | 'postgres'
  | 'minio'
  | 'account'
  | 'transactor'
  | 'collaborator'
  | 'front'
  | 'stats'
  | 'rekoni'
  | 'kvs'

export type CoreProbeResult = {
  ok: boolean
  probes: Record<CoreProbeName, boolean>
  missing: CoreProbeName[]
}

/** Required bundled listeners. fulltext is optional (needs on-site ES). */
function reachable(name: CoreProbeName, port: number, sockets?: Record<string, string>): Promise<boolean> {
  const sock = sockets?.[name]
  if (sock) {
    try {
      if (unixProbe(sock, 0.8).ok) return Promise.resolve(true)
    } catch {
      // fall through to TCP (same netns as the owner)
    }
  }
  return tcpOpen('127.0.0.1', port)
}

export async function probeCoreServices(
  ports: ServicePorts,
  postgres: number,
  minioApi: number,
  sockets?: Record<string, string>
): Promise<CoreProbeResult> {
  const probes = {
    postgres: await reachable('postgres', postgres, sockets),
    minio: await reachable('minio', minioApi, sockets),
    account: await reachable('account', ports.account, sockets),
    transactor: await reachable('transactor', ports.transactor, sockets),
    collaborator: await reachable('collaborator', ports.collaborator, sockets),
    front: await reachable('front', ports.front, sockets),
    stats: await reachable('stats', ports.stats, sockets),
    rekoni: await reachable('rekoni', ports.rekoni, sockets),
    kvs: await reachable('kvs', ports.kvs, sockets)
  } satisfies Record<CoreProbeName, boolean>
  const missing = (Object.keys(probes) as CoreProbeName[]).filter((name) => !probes[name])
  return { ok: missing.length === 0, probes, missing }
}

export async function stackServicesAlive(state: StackState): Promise<boolean> {
  if (state.status !== 'ready') return false
  const result = await probeCoreServices(state.ports, state.postgres, state.minio.api, state.sockets)
  return result.ok
}
