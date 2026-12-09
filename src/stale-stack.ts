import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { isPidAlive, type StackState } from './stack-lock.ts'
import { pgDataDir, postgresBin, postgresLibEnv, PG_USER } from './postgres.ts'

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

function pgAccepting(port: number): boolean {
  if (!port) return false
  const r = spawnSync(postgresBin('pg_isready'), ['-h', '127.0.0.1', '-p', String(port), '-U', PG_USER], {
    env: postgresLibEnv(),
    encoding: 'utf8'
  })
  return r.status === 0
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

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig)
  } catch {
    // ignore
  }
}

export type ReapResult = {
  /** A previous PostgreSQL on our pgdata that could not be stopped but accepts connections. */
  reusePostgresPort: number | null
  stopped: string[]
}

/**
 * Before a new owner starts the bundled stack, clean up the previous owner's
 * leftovers. When an adapter crashed (no graceful resign), its services kept
 * running; a fresh initAndStartPostgres then hit `lock file "postmaster.pid"
 * already exists` and startStack failed with "PostgreSQL did not become ready".
 *
 * Stops stale service pids from the old stack state (PostgreSQL with SIGINT =
 * fast shutdown), then checks pgdata/postmaster.pid. If that postmaster is
 * still alive and accepting connections (e.g. not signalable from here), its
 * port is returned so the caller reuses it instead of starting a second one.
 */
export async function reapStaleStack(stale: StackState | null, log = console.log): Promise<ReapResult> {
  const stopped: string[] = []
  const entries = Object.entries(stale?.servicePids ?? {}).filter(
    ([, pid]) => pid !== process.pid && isPidAlive(pid)
  )
  for (const [name, pid] of entries) {
    if (name === 'postgres') continue
    log('[huly] stopping stale', name, 'pid', pid)
    signal(pid, 'SIGTERM')
    stopped.push(name)
  }
  let left = await waitDead(entries.filter(([n]) => n !== 'postgres').map(([, p]) => p), 8_000)
  for (const pid of left) signal(pid, 'SIGKILL')

  const pm = readPostmasterPid()
  const pgPids = new Set<number>()
  const stalePg = stale?.servicePids?.postgres
  if (stalePg && isPidAlive(stalePg)) pgPids.add(stalePg)
  // Only signal the postmaster.pid owner when it really is our PostgreSQL
  // (accepting on the recorded port), not an unrelated reused pid.
  if (pm && pm.pid !== process.pid && isPidAlive(pm.pid) && pgAccepting(pm.port)) pgPids.add(pm.pid)
  for (const pid of pgPids) {
    log('[huly] stopping stale postgres pid', pid)
    signal(pid, 'SIGINT')
    stopped.push('postgres')
  }
  left = await waitDead([...pgPids], 20_000)
  if (left.length) {
    for (const pid of left) signal(pid, 'SIGQUIT')
    left = await waitDead(left, 5_000)
  }
  const after = readPostmasterPid()
  if (after && isPidAlive(after.pid) && pgAccepting(after.port)) {
    log('[huly] previous postgres still running on port', after.port, '; reusing it')
    return { reusePostgresPort: after.port, stopped }
  }
  return { reusePostgresPort: null, stopped }
}
