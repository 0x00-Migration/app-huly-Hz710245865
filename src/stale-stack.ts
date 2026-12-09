import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { type StackState } from './stack-lock.ts'
import { isPidAlive, pidMatches, signalIfMatches } from './identity.ts'
import { pgDataDir, pgSharedSocketDir, pgSocketDir, postgresBin, postgresLibEnv, PG_USER } from './postgres.ts'
import { markIntentional } from './proc.ts'
import { dataDir, vendorDir } from './paths.ts'
import { localTcpPortForSocket, socketPathFor } from './unix-bridge.ts'

export type PostmasterInfo = { pid: number; port: number }

/** Parse pgdata/postmaster.pid (line 1 = pid, line 4 = port). */
export function readPostmasterPid(data = pgDataDir()): PostmasterInfo | null {
  const file = join(data, 'postmaster.pid')
  if (!existsSync(file)) return null
  try {
    const lines = readFileSync(file, 'utf8').split('\n')
    const pid = Number(lines[0]?.trim())
    const port = Number(lines[3]?.trim())
    if (!Number.isInteger(pid) || pid <= 0) return null
    return { pid, port: Number.isInteger(port) ? port : 0 }
  } catch {
    return null
  }
}

/**
 * A string that must appear in /proc/<pid>/cmdline of the bundled process
 * `name`. Every kill of a recorded pid is gated on it (see identity.ts): a pid
 * recorded in another window's PID namespace may name an unrelated process.
 */
export function serviceNeedle(name: string): string {
  if (name === 'postgres') return pgDataDir()
  if (name === 'minio') return join(dataDir(), 'minio')
  if (name === 'hulykvs' || name === 'kvs') return join(vendorDir(), 'hulykvs')
  if (name.startsWith('bridge-')) return socketPathFor(name.slice('bridge-'.length))
  return join(vendorDir(), 'services', name, 'bundle.js')
}

type PgEndpoint = { label: string; host: string; port: number; reuse: () => Promise<number> }

/**
 * pg_isready exit status: 0 accepting, 1 rejecting (starting up / shutting
 * down — still alive and still holding pgdata), 2 no response, 3 no attempt.
 * Asynchronous: this runs while the adapter must keep its heartbeat and keep
 * answering page requests.
 */
function pgStatus(host: string, port: number): Promise<number> {
  if (!port || !host) return Promise.resolve(3)
  return new Promise((resolve) => {
    let settled = false
    const done = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    }
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(postgresBin('pg_isready'), ['-h', host, '-p', String(port), '-U', PG_USER, '-t', '2'], {
        env: postgresLibEnv(),
        stdio: 'ignore'
      })
    } catch {
      resolve(3)
      return
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // ignore
      }
      done(3)
    }, 5_000)
    proc.once('error', () => done(3))
    proc.once('close', (code) => done(typeof code === 'number' ? code : 3))
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitDead(pids: number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs
  let alive = pids.filter(isPidAlive)
  while (alive.length && Date.now() < deadline) {
    await sleep(200)
    alive = alive.filter(isPidAlive)
  }
  return alive
}

/**
 * Wait while PostgreSQL is "rejecting" (starting up or shutting down).
 * Returns the settled status: 0 accepting, otherwise gone (2/3), or 1 if it
 * never settled.
 */
async function pgSettle(ep: PgEndpoint, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let st = await pgStatus(ep.host, ep.port)
  while (st === 1 && Date.now() < deadline) {
    await sleep(300)
    st = await pgStatus(ep.host, ep.port)
  }
  return st
}

/** Directory with `.s.PGSQL.5432` → the shared bridge socket (legacy stacks). */
function bridgeAsPgSocketDir(): string {
  const bridge = socketPathFor('postgres')
  if (!existsSync(bridge)) return ''
  const dir = join(dataDir(), 'run', 'pgprobe')
  try {
    mkdirSync(dir, { recursive: true })
    const link = join(dir, '.s.PGSQL.5432')
    rmSync(link, { force: true })
    symlinkSync(bridge, link)
    return dir
  } catch {
    return ''
  }
}

function removeStalePgLocks(pm: PostmasterInfo): void {
  const data = pgDataDir()
  try {
    renameSync(join(data, 'postmaster.pid'), join(data, `postmaster.pid.stale-${Date.now()}`))
  } catch {
    // ignore
  }
  const shared = pgSharedSocketDir()
  if (shared && existsSync(shared)) {
    for (const f of readdirSync(shared)) {
      if (f.startsWith('.s.PGSQL.')) rmSync(join(shared, f), { force: true })
    }
  }
  const sock = pgSocketDir()
  for (const f of [`.s.PGSQL.${pm.port}`, `.s.PGSQL.${pm.port}.lock`]) {
    try {
      rmSync(join(sock, f), { force: true })
    } catch {
      // ignore
    }
  }
}

export type ReapResult = {
  /** A previous PostgreSQL on our pgdata that could not be stopped but accepts connections. */
  reusePostgresPort: number | null
  stopped: string[]
}

/**
 * Before a new owner starts the bundled stack, clean up the previous owner's
 * leftovers so a second postmaster never runs on the same pgdata.
 *
 * Namespace-safe version:
 *  - Recorded service pids are only signalled when /proc/<pid>/cmdline proves
 *    they are the process we mean (pids from another window's PID namespace
 *    are skipped instead of hitting an unrelated process).
 *  - A PostgreSQL we cannot signal but can reach (shared socket dir
 *    `pgsock/`, 127.0.0.1 in this netns, or the legacy bridge socket) is
 *    REUSED, never shut down from here: its owner window may only be slow,
 *    and stopping a database another window still uses would break it.
 *  - If postmaster.pid exists but no PostgreSQL answers anywhere, the cluster
 *    is dead (e.g. the app was fully closed and its whole sandbox killed). The
 *    stale postmaster.pid is moved aside: in a fresh PID namespace the old pid
 *    number often belongs to another process, and PostgreSQL would refuse to
 *    start with "lock file postmaster.pid already exists".
 */
export async function reapStaleStack(stale: StackState | null, log = console.log): Promise<ReapResult> {
  const stopped: string[] = []
  const others = Object.entries(stale?.servicePids ?? {}).filter(([name]) => name !== 'postgres')
  const signalled: number[] = []
  for (const [name, pid] of others) {
    markIntentional(pid)
    if (signalIfMatches(pid, serviceNeedle(name), 'SIGTERM')) {
      log('[huly] stopping stale', name, 'pid', pid)
      signalled.push(pid)
      stopped.push(name)
    }
  }
  const left = await waitDead(signalled, 8_000)
  for (const pid of left) {
    const name = others.find(([, p]) => p === pid)?.[0] ?? ''
    signalIfMatches(pid, serviceNeedle(name), 'SIGKILL')
  }

  const pm = readPostmasterPid()
  const pgNeedle = pgDataDir()
  // 1) PostgreSQL visible (and provably ours) in this PID namespace: signal it.
  const pgPids = new Set<number>()
  const stalePg = stale?.servicePids?.postgres
  if (stalePg && pidMatches(stalePg, pgNeedle)) pgPids.add(stalePg)
  if (pm && pm.pid !== process.pid && pidMatches(pm.pid, pgNeedle)) pgPids.add(pm.pid)
  for (const pid of pgPids) {
    log('[huly] stopping stale postgres pid', pid)
    markIntentional(pid)
    signalIfMatches(pid, pgNeedle, 'SIGINT')
    stopped.push('postgres')
  }
  let pgLeft = await waitDead([...pgPids], 20_000)
  if (pgLeft.length) {
    for (const pid of pgLeft) signalIfMatches(pid, pgNeedle, 'SIGQUIT')
    pgLeft = await waitDead(pgLeft, 5_000)
  }

  const after = readPostmasterPid()
  if (!after) return { reusePostgresPort: null, stopped }

  // 2) Still a postmaster.pid: find out whether that cluster is alive anywhere.
  const endpoints: PgEndpoint[] = []
  const shared = pgSharedSocketDir()
  if (shared) {
    endpoints.push({
      label: 'shared socket',
      host: shared,
      port: after.port,
      reuse: () => localTcpPortForSocket(join(shared, `.s.PGSQL.${after.port}`))
    })
  }
  endpoints.push({ label: '127.0.0.1', host: '127.0.0.1', port: after.port, reuse: async () => after.port })
  const legacy = bridgeAsPgSocketDir()
  if (legacy) {
    endpoints.push({
      label: 'bridge socket',
      host: legacy,
      port: 5432,
      reuse: () => localTcpPortForSocket(socketPathFor('postgres'))
    })
  }

  for (const ep of endpoints) {
    const st = await pgSettle(ep, 30_000)
    if (st === 1) {
      throw new Error('a previous PostgreSQL on the data directory neither came up nor shut down within 30s; close every Huly window and open it again')
    }
    if (st !== 0) continue
    try {
      const port = await ep.reuse()
      log('[huly] previous postgres still running (reached via', ep.label, '); reusing it on port', port)
      return { reusePostgresPort: port, stopped }
    } catch (err) {
      log('[huly] could not reuse previous postgres via', ep.label, err instanceof Error ? err.message : err)
      throw new Error('a previous PostgreSQL is still running on the data directory and cannot be reached from this window; close every Huly window and open it again')
    }
  }

  const still = readPostmasterPid()
  if (still) {
    log('[huly] postmaster.pid', still.pid, 'port', still.port, 'is stale (no postgres answers); moving it aside')
    removeStalePgLocks(still)
  }
  return { reusePostgresPort: null, stopped }
}
