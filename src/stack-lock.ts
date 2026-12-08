import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  /** PID namespace (/proc/self/ns/pid) the pids above were recorded in. */
  pidNs?: string
}

export function statePath(): string {
  return join(dataDir(), 'stack-state.json')
}

export function lockDirPath(): string {
  return join(dataDir(), 'stack.lock')
}

let ownPidNs: string | undefined

function readOr(read: () => string): string {
  try {
    return read()
  } catch {
    return ''
  }
}

/**
 * This process's PID namespace; '' where there is none to read (not Linux). The kernel reuses namespace inode
 * numbers, so the inode is joined by when the namespace's pid 1 started and by the boot.
 */
export function pidNamespace(): string {
  if (ownPidNs === undefined) {
    const ns = readOr(() => readlinkSync('/proc/self/ns/pid'))
    const initStat = readOr(() => readFileSync('/proc/1/stat', 'utf8'))
    const initStart = initStat ? initStat.slice(initStat.lastIndexOf(')') + 2).split(' ')[19] ?? '' : ''
    const boot = readOr(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim())
    ownPidNs = ns ? [ns, initStart, boot].join(' ') : ''
  }
  return ownPidNs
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

/**
 * A pid read from the state file, recorded in PID namespace `ns`. Each acdes sandbox has its own PID namespace,
 * and a new one numbers its processes the same way, so a pid left by an adapter that was killed (not shut down)
 * is usually some other live process here. A pid recorded in another namespace (or by a version that did not
 * record one) says nothing about this one: treat it as gone.
 */
export function isRecordedPidAlive(pid: number, ns: string | undefined): boolean {
  return (ns ?? '') === pidNamespace() && isPidAlive(pid)
}

function lockPidPath(): string {
  return join(lockDirPath(), 'pid')
}

/** A lock from another PID namespace cannot be checked by pid: it is stale once it is older than any hold. */
const FOREIGN_LOCK_STALE_MS = 15_000

function lockHolderAlive(): boolean {
  const path = lockPidPath()
  if (!existsSync(path)) return false
  const [pidText, ns = ''] = readFileSync(path, 'utf8').trim().split('\n')
  const pid = Number(pidText)
  if (ns === pidNamespace()) return isPidAlive(pid)
  try {
    return Date.now() - statSync(path).mtimeMs < FOREIGN_LOCK_STALE_MS
  } catch {
    return false
  }
}

function lockHeldByMe(): boolean {
  const path = lockPidPath()
  if (!existsSync(path)) return false
  const [pidText, ns = ''] = readFileSync(path, 'utf8').trim().split('\n')
  return Number(pidText) === process.pid && ns === pidNamespace()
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
      writeFileSync(lockPidPath(), `${process.pid}\n${pidNamespace()}`)
      return true
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : ''
      if (code !== 'EEXIST') throw err
      if (!lockHolderAlive()) {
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
  if (!lockHeldByMe() && lockHolderAlive()) return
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
  writeFileSync(tmp, JSON.stringify({ ...state, pidNs: pidNamespace() }, null, 2) + '\n')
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
  const members = [...new Set(state.members.filter((pid) => isRecordedPidAlive(pid, state.pidNs)))]
  const ownerPid = isRecordedPidAlive(state.ownerPid, state.pidNs) ? state.ownerPid : members[0] ?? 0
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
