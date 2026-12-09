import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { probeMany, tcpProbeAsync, type ProbeTarget } from './probe.ts'
import { dataDir } from './paths.ts'
import { SELF_ID, SELF_NS, isPidAlive, peerAlive, sameNs, type Peer } from './identity.ts'
import type { MinioPorts } from './minio.ts'
import type { ServicePorts } from './services.ts'

export { isPidAlive } from './identity.ts'

export type StackState = {
  version: 1
  status: 'starting' | 'ready'
  /** Informational only: a pid in the owner's PID namespace. Use ownerId. */
  ownerPid: number
  /** Informational only (pids of live peers, each in its own namespace). */
  members: number[]
  ports: ServicePorts
  minio: MinioPorts
  postgres: number
  fulltextStarted: boolean
  /** Pids valid in `pidNs` only. Never signal them without pidMatches(). */
  servicePids: Record<string, number>
  startedAt: string
  /** Shared AF_UNIX sockets in the app data dir (cross-netns). */
  sockets?: Record<string, string>
  /**
   * Redpanda address the queue services (transactor, workspace) were started
   * with, whether it was reachable then, and — if they could not be restarted
   * from this adapter — why.
   */
  queue?: { broker: string; ok: boolean; stale?: string }
  /** Adapter id of the owner (see identity.ts). */
  ownerId?: string
  /** Heartbeats of every adapter attached to this stack, by adapter id. */
  peers?: Record<string, Peer>
  /** PID namespace servicePids belong to. */
  pidNs?: string
  /**
   * Network namespace the bundled services listen in (127.0.0.1 there). Set
   * once when a stack is claimed; only an adapter in this namespace can start
   * services that must reach the others over 127.0.0.1 (fulltext, queue).
   */
  netNs?: string
  /** Redpanda/ES addresses fulltext was started with. */
  fulltextWith?: { redpanda: string; elasticsearch: string }
}

export function statePath(): string {
  return join(dataDir(), 'stack-state.json')
}

export function lockDirPath(): string {
  return join(dataDir(), 'stack.lock')
}

// ---------------------------------------------------------------- mutex ---
//
// A directory lock with a lease. The old lock stored only a pid and broke the
// lock whenever that pid looked dead — which, across acdes PID namespaces, it
// always did, so two windows could hold the "mutex" at the same time.

const LOCK_LEASE_MS = 20_000

type Holder = { id: string; pid: number; ns: string; ts: number }

function holderPath(): string {
  return join(lockDirPath(), 'holder.json')
}

function readHolder(): Holder | null {
  try {
    const h = JSON.parse(readFileSync(holderPath(), 'utf8')) as Holder
    return h && typeof h.id === 'string' && typeof h.ts === 'number' ? h : null
  } catch {
    return null
  }
}

function holderStale(h: Holder | null): boolean {
  if (!h) {
    // Creator is between mkdir and writing holder.json; give it a moment.
    try {
      return Date.now() - statSync(lockDirPath()).mtimeMs > 3_000
    } catch {
      return true
    }
  }
  if (h.id === SELF_ID) return false
  if (sameNs(h.ns) && !isPidAlive(h.pid)) return true
  return Date.now() - h.ts > LOCK_LEASE_MS
}

function tryLockOnce(): boolean {
  const dir = lockDirPath()
  try {
    mkdirSync(dir)
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : ''
    if (code !== 'EEXIST') throw err
    const h = readHolder()
    if (!holderStale(h)) return false
    // Break the stale lock by renaming it away (atomic), after re-checking it
    // is still the same holder we judged stale.
    const again = readHolder()
    if ((h?.id ?? null) !== (again?.id ?? null) || (h?.ts ?? 0) !== (again?.ts ?? 0)) return false
    const trash = `${dir}.stale-${SELF_ID}-${Date.now()}`
    try {
      renameSync(dir, trash)
      rmSync(trash, { recursive: true, force: true })
    } catch {
      // someone else broke it first
    }
    return false
  }
  const h: Holder = { id: SELF_ID, pid: process.pid, ns: SELF_NS, ts: Date.now() }
  writeFileSync(holderPath(), JSON.stringify(h))
  return true
}

function renewLease(): void {
  const h = readHolder()
  if (!h || h.id !== SELF_ID) return
  try {
    const tmp = `${holderPath()}.${SELF_ID}.tmp`
    writeFileSync(tmp, JSON.stringify({ ...h, ts: Date.now() }))
    renameSync(tmp, holderPath())
  } catch {
    // ignore
  }
}

function sleepSync(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(buf, 0, 0, ms)
}

/** Blocking variant. Only for the shutdown path (signal handler). */
export function acquireMutex(timeoutMs = 3_000): boolean {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (tryLockOnce()) return true
    sleepSync(50)
  }
  return false
}

export function releaseMutex(): void {
  const h = readHolder()
  if (h && h.id !== SELF_ID) return
  try {
    rmSync(lockDirPath(), { recursive: true, force: true })
  } catch {
    // ignore
  }
}

let inProcess: Promise<unknown> = Promise.resolve()

/**
 * Run `fn` while holding the stack lock. Serialised within this process
 * (heartbeat timer vs. attach/publish) and across adapters via the lease.
 * Resolves `{ ok: false }` if the lock could not be taken in time.
 */
export function withStackLock<T>(
  fn: () => T | Promise<T>,
  timeoutMs = 5_000
): Promise<{ ok: true; value: T } | { ok: false }> {
  const run = async (): Promise<{ ok: true; value: T } | { ok: false }> => {
    const start = Date.now()
    let got = false
    while (Date.now() - start < timeoutMs) {
      if (tryLockOnce()) {
        got = true
        break
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    if (!got) return { ok: false }
    // Renew the lease while held: on a slow machine the work under the lock
    // (probes) must not outlive LOCK_LEASE_MS and let a second holder in.
    const renew = setInterval(renewLease, LOCK_LEASE_MS / 4)
    try {
      return { ok: true, value: await fn() }
    } finally {
      clearInterval(renew)
      releaseMutex()
    }
  }
  const p = inProcess.then(run, run)
  inProcess = p.catch(() => {})
  return p
}

// ---------------------------------------------------------------- state ---

export function readState(): StackState | null {
  const path = statePath()
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as StackState
    if (raw && raw.version === 1 && raw.ports && raw.minio && typeof raw.postgres === 'number') {
      if (!raw.servicePids || typeof raw.servicePids !== 'object') raw.servicePids = {}
      if (!Array.isArray(raw.members)) raw.members = []
      if (!raw.peers || typeof raw.peers !== 'object') raw.peers = {}
      return raw
    }
  } catch {
    // ignore unreadable state
  }
  return null
}

export function writeState(state: StackState): void {
  const path = statePath()
  const tmp = `${path}.${SELF_ID}.tmp`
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

/** Is the recorded owner adapter still alive (heartbeat, not pid)? */
export function ownerAlive(state: StackState): boolean {
  if (state.ownerId && state.ownerId === SELF_ID) return true
  if (state.ownerId) return peerAlive(state.peers?.[state.ownerId])
  // Legacy state (no heartbeat): only a pid recorded in our own namespace counts.
  return sameNs(state.pidNs) && isPidAlive(state.ownerPid)
}

/** Drop peers whose heartbeat expired; recompute informational fields. */
export function pruneMembers(state: StackState): StackState {
  const now = Date.now()
  const peers: Record<string, Peer> = {}
  for (const [id, p] of Object.entries(state.peers ?? {})) {
    if (id === SELF_ID || peerAlive(p, now)) peers[id] = p
  }
  const owner = ownerAlive({ ...state, peers }) ? state.ownerId : undefined
  return {
    ...state,
    peers,
    ownerId: owner,
    ownerPid: owner ? state.ownerPid : 0,
    members: Object.values(peers).map((p) => p.pid)
  }
}

/** Other live adapters (excluding this one). */
export function otherLivePeers(state: StackState): string[] {
  const now = Date.now()
  return Object.entries(state.peers ?? {})
    .filter(([id, p]) => id !== SELF_ID && peerAlive(p, now))
    .map(([id]) => id)
}

export function selfPeer(): Peer {
  return { pid: process.pid, ns: SELF_NS, seen: Date.now() }
}

// --------------------------------------------------------------- probes ---

export async function tcpOpen(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  if (!port) return false
  const timeoutSec = Math.max(0.2, Math.min(5, timeoutMs / 1000))
  return (await tcpProbeAsync(host, port, timeoutSec)).ok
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

const CORE_NAMES: CoreProbeName[] = [
  'postgres',
  'minio',
  'account',
  'transactor',
  'collaborator',
  'front',
  'stats',
  'rekoni',
  'kvs'
]

/**
 * Required bundled listeners. fulltext is optional (needs on-site ES).
 * Shared unix sockets are tried first, with the EOF check so a live python
 * bridge in front of a dead service no longer counts as "up"; then TCP in
 * this netns. All probes of a phase run in one async python3.
 */
export async function probeCoreServices(
  ports: ServicePorts,
  postgres: number,
  minioApi: number,
  sockets?: Record<string, string>
): Promise<CoreProbeResult> {
  const portOf = (name: CoreProbeName): number =>
    name === 'postgres' ? postgres : name === 'minio' ? minioApi : ports[name]
  const probes = {} as Record<CoreProbeName, boolean>
  const unixNames = CORE_NAMES.filter((n) => sockets?.[n])
  const unixRes = await probeMany(
    unixNames.map((n): ProbeTarget => ({ kind: 'unix', path: sockets![n], eof: true }))
  )
  unixNames.forEach((n, i) => (probes[n] = unixRes[i].ok))
  const tcpNames = CORE_NAMES.filter((n) => !probes[n] && portOf(n) > 0)
  const tcpRes = await probeMany(
    tcpNames.map((n): ProbeTarget => ({ kind: 'tcp', host: '127.0.0.1', port: portOf(n) })),
    0.8
  )
  tcpNames.forEach((n, i) => (probes[n] = tcpRes[i].ok))
  for (const n of CORE_NAMES) probes[n] = probes[n] === true
  const missing = CORE_NAMES.filter((name) => !probes[name])
  return { ok: missing.length === 0, probes, missing }
}

export async function stackServicesAlive(state: StackState): Promise<boolean> {
  if (state.status !== 'ready') return false
  const result = await probeCoreServices(state.ports, state.postgres, state.minio.api, state.sockets)
  return result.ok
}
