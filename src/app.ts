import { configMtime, loadConfig, parseElasticsearch, parseRedpanda, saveConfig, type AppConfig } from './config.ts'
import { checkExternal, type ExternalStatus } from './health.ts'
import { freePort } from './ports.ts'
import { initAndStartPostgres, waitPostgres, pgPort, setPgPort } from './postgres.ts'
import { startMinio, type MinioPorts } from './minio.ts'
import {
  startCoreServices,
  startFulltext,
  startQueueService,
  waitTransactor,
  QUEUE_SERVICES,
  type ServicePorts
} from './services.ts'
import { childRunning, listChildren, restartPending, setShuttingDown, stopAll, stopOne } from './proc.ts'
import {
  acquireMutex,
  isPidAlive,
  otherLivePeers,
  ownerAlive,
  probeCoreServices,
  pruneMembers,
  readState,
  releaseMutex,
  removeState,
  selfPeer,
  tcpOpen,
  withStackLock,
  writeState,
  type CoreProbeResult,
  type StackState
} from './stack-lock.ts'
import { routesFor, proxyHttp, isWebSocketRequest, attachWsProxy, wsHandlers } from './proxy.ts'
import { setupPageHtml, bannerSnippet, enterWaitPageHtml } from './setup-page.ts'
import { prepareFrontHtml, preparedEnterHtml } from './front-html.ts'
import { dataDir, HULY_TAG, publicOrigin } from './paths.ts'
import { currentSocketMap, ensureUnixBridges } from './unix-bridge.ts'
import { reapStaleStack, serviceNeedle } from './stale-stack.ts'
import { HEARTBEAT_MS, SELF_ID, SELF_NETNS, SELF_NS, pidCmdline, pidMatches, signalIfMatches } from './identity.ts'
import { reindexAllWorkspacesOnce } from './fulltext-reindex.ts'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

export type Runtime = {
  cfg: AppConfig
  ports: ServicePorts
  minio: MinioPorts
  status: ExternalStatus
  fulltextStarted: boolean
  /** Redpanda/ES the running fulltext was started with (null = unknown). */
  fulltextWith: { redpanda: string; elasticsearch: string } | null
  /** owner starts postgres/services; member only proxies to that stack. */
  stackRole: 'none' | 'owner' | 'member'
  /** True only after this process has finished attach-or-start. */
  stackReady: boolean
  /** Set when startStack fails (e.g. bundled PostgreSQL did not start). */
  stackError: string | null
  /** Shared AF_UNIX sockets for bundled services (cross-netns). */
  sockets: Record<string, string>
  /** Broker the queue services were started with and whether it was reachable then. */
  queue: { broker: string; ok: boolean; stale?: string } | null
  /** Network namespace the shared stack's services listen in (see hostsStack). */
  stackNetNs: string | null
  ready: Promise<void>
}

export const runtime: Runtime = {
  cfg: {
    redpanda: '127.0.0.1:9092',
    elasticsearch: 'http://127.0.0.1:9200',
    secret: '',
    minioUser: 'huly',
    minioPassword: ''
  },
  ports: {
    account: 0,
    transactor: 0,
    collaborator: 0,
    front: 0,
    fulltext: 0,
    stats: 0,
    rekoni: 0,
    kvs: 0
  },
  minio: { api: 0, console: 0 },
  status: {
    redpanda: { ok: false, address: '', detail: 'starting' },
    elasticsearch: { ok: false, address: '', detail: 'starting' }
  },
  fulltextStarted: false,
  fulltextWith: null,
  stackRole: 'none',
  stackReady: false,
  stackError: null,
  sockets: {},
  queue: null,
  stackNetNs: null,
  ready: Promise.resolve()
}

/**
 * True when this adapter runs in the network namespace where the shared
 * stack's services listen. fulltext, transactor and workspace reach account,
 * stats, rekoni, PostgreSQL and MinIO at 127.0.0.1:<port>, which exists only
 * in that namespace. An adapter in another window (even one that took over
 * as owner) must never start them: a fulltext started there could not reach
 * account ("Workspace not available for token"), yet it joined the Kafka
 * consumer group, took the tx partition and silently dropped new issues.
 * Legacy state without netNs: only the adapter that runs PostgreSQL itself.
 */
export function hostsStack(): boolean {
  if (runtime.stackNetNs) return !!SELF_NETNS && runtime.stackNetNs === SELF_NETNS
  return childRunning('postgres')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function allocatePorts(): Promise<void> {
  const keys = [
    'account',
    'transactor',
    'collaborator',
    'front',
    'fulltext',
    'stats',
    'rekoni',
    'kvs'
  ] as const
  for (const key of keys) {
    runtime.ports[key] = await freePort()
  }
  runtime.minio.api = await freePort()
  runtime.minio.console = await freePort()
}

// ------------------------------------------------------ external status ---
//
// Cached for a few seconds and shared between concurrent callers: the setup
// page of every window polls /__huly/api/status every 2 s, and each check
// used to block the event loop for up to 3 s when Redpanda was down.

let extCache: { key: string; at: number; value: ExternalStatus } | null = null
let extInflight: { key: string; promise: Promise<ExternalStatus> } | null = null
const EXT_TTL_MS = 3_000

function extKey(): string {
  return `${runtime.cfg.redpanda}\n${runtime.cfg.elasticsearch}`
}

function decorate(status: ExternalStatus): ExternalStatus {
  const stale = runtime.queue?.stale
  if (!stale || !status.redpanda.ok) return status
  return {
    ...status,
    redpanda: { ...status.redpanda, detail: `${status.redpanda.detail}; ${stale}` }
  }
}

export async function externalStatus(force = false): Promise<ExternalStatus> {
  const key = extKey()
  if (!force && extCache && extCache.key === key && Date.now() - extCache.at < EXT_TTL_MS) {
    return decorate(extCache.value)
  }
  if (extInflight && extInflight.key === key) return decorate(await extInflight.promise)
  const promise = checkExternal(runtime.cfg)
  extInflight = { key, promise }
  try {
    const value = await promise
    if (extKey() === key) {
      extCache = { key, at: Date.now(), value }
      runtime.status = value
    }
    return decorate(value)
  } finally {
    if (extInflight?.promise === promise) extInflight = null
  }
}

// ------------------------------------------------ foreign-process helpers ---

/** Pids visible in this PID namespace whose cmdline contains `needle`. */
function findPids(needle: string): number[] {
  const out: number[] = []
  let entries: string[] = []
  try {
    entries = readdirSync('/proc')
  } catch {
    return out
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue
    const pid = Number(e)
    if (pid === process.pid) continue
    if (pidCmdline(pid).includes(needle)) out.push(pid)
  }
  return out
}

async function serviceListening(name: string): Promise<boolean> {
  const port = (runtime.ports as Record<string, number>)[name]
  return port ? tcpOpen('127.0.0.1', port) : false
}

/**
 * Stop a bundled service we may not have started ourselves (we took over
 * ownership). Only processes provably ours (cmdline) in this namespace are
 * signalled.
 *
 * Returns true only when the service is provably stopped. A service that is
 * not visible here may well be running in another window's PID/net namespace
 * (where our TCP probe cannot see it either); then this returns false and the
 * caller must NOT start a second copy (a second workspace/transactor would
 * consume the same Kafka topics).
 */
async function stopService(name: string, state: StackState | null): Promise<boolean> {
  if (childRunning(name) || restartPending(name)) {
    stopOne(name)
    for (let i = 0; i < 50 && childRunning(name); i++) await sleep(200)
    if (childRunning(name)) stopOne(name, 'SIGKILL')
    return true
  }
  const needle = serviceNeedle(name)
  const pids = new Set(findPids(needle))
  const recorded = state?.servicePids?.[name]
  if (recorded && pidMatches(recorded, needle)) pids.add(recorded)
  if (pids.size > 0) {
    for (const pid of pids) signalIfMatches(pid, needle, 'SIGTERM')
    const deadline = Date.now() + 10_000
    while ([...pids].some(isPidAlive) && Date.now() < deadline) await sleep(200)
    for (const pid of pids) signalIfMatches(pid, needle, 'SIGKILL')
    return true
  }
  // Invisible here. That proves "stopped" only if the stack's processes were
  // recorded in this very PID namespace and nothing listens on its port.
  if (!state?.pidNs || state.pidNs !== SELF_NS) return false
  return !(await serviceListening(name))
}

// ------------------------------------------------------------ task budget ---

/**
 * Tasks (processes + threads) used vs. allowed in this adapter's cgroup.
 * acdes limits an app to 256 tasks, and its localPorts forwarder (Redpanda /
 * Elasticsearch) may break near that limit, so this is reported in
 * /__huly/api/status and logged when it gets close.
 */
export function taskUsage(): { current: number; max: number | null } | null {
  const read = (p: string): string | null => {
    try {
      return readFileSync(p, 'utf8').trim()
    } catch {
      return null
    }
  }
  const dirs = ['/sys/fs/cgroup']
  const cg = read('/proc/self/cgroup')
  const rel = cg
    ?.split(String.fromCharCode(10))
    .find((l) => l.startsWith('0::'))
    ?.slice(3)
    .trim()
  if (rel && rel !== '/') dirs.push(`/sys/fs/cgroup${rel}`)
  for (const d of dirs.reverse()) {
    const cur = read(`${d}/pids.current`)
    if (cur == null) continue
    const max = read(`${d}/pids.max`)
    return { current: Number(cur), max: max && max !== 'max' ? Number(max) : null }
  }
  return null
}

let lastTaskWarn = 0

function warnTaskBudget(): void {
  const t = taskUsage()
  if (!t || !t.max) return
  if (t.current >= t.max * 0.8 && Date.now() - lastTaskWarn > 60_000) {
    lastTaskWarn = Date.now()
    console.warn('[huly] task budget high:', t.current, 'of', t.max, 'processes+threads in this sandbox')
  }
}

// ------------------------------------------------------- queue services ---

let queueRestart: Promise<void> | null = null
let queueRetryAt = 0

/**
 * transactor / workspace build their Kafka client from QUEUE_CONFIG once at
 * start. If Redpanda was down then (or the address changed on the setup
 * page), workspace kept failing with ECONNREFUSED / KafkaJSNumberOfRetriesExceeded
 * forever. Once Redpanda answers at the configured address, restart them.
 *
 * Only services this adapter can provably stop are restarted; a port probe
 * alone is not trusted (an old transactor on the port made a failed restart
 * look successful). Failures back off for a minute instead of looping.
 */
async function ensureQueueServicesCurrent(): Promise<void> {
  if (runtime.stackRole !== 'owner' || !runtime.stackReady) return
  if (!runtime.status.redpanda.ok) return
  const q = runtime.queue
  if (q && q.ok && q.broker === runtime.cfg.redpanda) return
  if (queueRestart) return queueRestart
  if (Date.now() < queueRetryAt) return
  const broker = runtime.cfg.redpanda
  if (!hostsStack()) {
    // Starting transactor/workspace here would put them in a namespace where
    // the rest of the stack is unreachable.
    if (!q?.stale) {
      console.warn('[huly] queue services run in another window\'s sandbox; not restarting them from here')
      runtime.queue = {
        broker: q?.broker ?? broker,
        ok: false,
        stale: '队列服务在另一个窗口的沙箱里运行，无法从这里重启；请关闭所有 Huly 窗口后重新打开'
      }
    }
    queueRetryAt = Date.now() + 60_000
    return
  }
  queueRestart = (async () => {
    const state = readState()
    console.log('[huly] redpanda reachable at', broker, '; restarting queue services (started with', q, ')')
    for (const name of QUEUE_SERVICES) {
      const ok = await stopService(name, state)
      if (!ok) {
        const why = `队列服务（${name}）在另一个窗口的沙箱里运行，无法从这里重启；请关闭所有 Huly 窗口后重新打开`
        console.warn('[huly] cannot restart', name, 'from this adapter (runs in another namespace)')
        runtime.queue = { broker: q?.broker ?? broker, ok: false, stale: why }
        queueRetryAt = Date.now() + 60_000
        await publishStackState()
        return
      }
    }
    for (const name of QUEUE_SERVICES) startQueueService(name, runtime.cfg, runtime.ports, runtime.minio)
    await waitTransactor(runtime.ports)
    runtime.queue = { broker, ok: true }
    await publishStackState({ status: 'ready' })
    console.log('[huly] queue services restarted against', broker)
  })()
    .catch((err) => {
      console.error('[huly] queue service restart failed', err)
      runtime.queue = { broker, ok: false, stale: `队列服务重启失败：${errText(err).split('\n')[0]}` }
      queueRetryAt = Date.now() + 60_000
    })
    .finally(() => {
      queueRestart = null
    })
  return queueRestart
}

// -------------------------------------------------------------- fulltext ---

let fulltextStarting: Promise<void> | null = null

/**
 * Is a fulltext for this stack still running? Checked by process (/proc
 * cmdline, same PID namespace; no spawn) before the TCP probe: on CES an
 * adapter reloaded in the same sandbox saw one failed python probe (the app
 * was close to its 256-task limit) and started a second fulltext next to the
 * running one (2026-12-09 23:37).
 */
async function fulltextAlive(): Promise<boolean> {
  if (childRunning('fulltext') || restartPending('fulltext')) return true
  if (findPids(serviceNeedle('fulltext')).length > 0) return true
  return serviceListening('fulltext')
}
let fulltextRetryAt = 0

/**
 * Start fulltext once both on-site services answer. Guarded so concurrent
 * status polls (every window, every 2 s) can no longer spawn several
 * fulltext processes while the first one is still booting; restarts it when
 * the Redpanda/ES address changed (also from another window). Never waits for
 * fulltext to finish booting — callers are HTTP handlers.
 */
async function maybeStartFulltext(): Promise<void> {
  await externalStatus()
  if (runtime.stackRole !== 'owner' || !runtime.stackReady) return
  void ensureQueueServicesCurrent()
  // Only the window whose sandbox holds the stack manages fulltext (see hostsStack).
  if (!hostsStack()) return
  if (fulltextStarting) return
  const want = { redpanda: runtime.cfg.redpanda, elasticsearch: runtime.cfg.elasticsearch }
  if (runtime.fulltextStarted) {
    const w = runtime.fulltextWith
    if (w && (w.redpanda !== want.redpanda || w.elasticsearch !== want.elasticsearch)) {
      if (!(await stopService('fulltext', readState()))) {
        // Running in another window's sandbox: starting a second one here
        // would index twice. Keep it; closing all windows applies the change.
        if (Date.now() >= fulltextRetryAt) {
          console.warn('[huly] fulltext runs in another window; new Redpanda/ES addresses apply after all Huly windows are closed')
          fulltextRetryAt = Date.now() + 60_000
        }
        return
      }
      console.log('[huly] external addresses changed; fulltext stopped, starting it again')
      runtime.fulltextStarted = false
      fulltextRetryAt = 0
    } else if (!(await fulltextAlive())) {
      // Started by an earlier owner and gone since.
      runtime.fulltextStarted = false
    }
  }
  if (runtime.fulltextStarted) return
  if (!(runtime.status.redpanda.ok && runtime.status.elasticsearch.ok)) return
  if (Date.now() < fulltextRetryAt) return
  fulltextStarting = (async () => {
    try {
      await startFulltext(runtime.cfg, runtime.ports, runtime.minio)
      runtime.fulltextStarted = true
      runtime.fulltextWith = want
      console.log('[huly] fulltext started')
      await publishStackState({ status: 'ready', fulltextStarted: true })
      // Recover documents whose index events earlier builds may have lost
      // (a fulltext in another window's sandbox consumed and dropped them).
      void reindexAllWorkspacesOnce(runtime.cfg, runtime.ports.fulltext).catch((err) =>
        console.error('[huly] fulltext reindex failed; will retry on next fulltext start', err)
      )
    } catch (err) {
      stopOne('fulltext')
      fulltextRetryAt = Date.now() + 60_000
      console.error('[huly] fulltext failed to start; retrying in 60s', err)
    }
  })().finally(() => {
    fulltextStarting = null
  })
}

// ------------------------------------------------------------ stack state ---

function childPids(): Record<string, number> {
  const out: Record<string, number> = {}
  for (const { name, proc } of listChildren()) {
    if (proc.pid && proc.exitCode == null) out[name] = proc.pid
  }
  return out
}

function applyStackState(state: StackState): void {
  runtime.ports = state.ports
  runtime.minio = state.minio
  setPgPort(state.postgres)
  runtime.fulltextStarted = state.fulltextStarted
  if (state.fulltextWith) runtime.fulltextWith = state.fulltextWith
  if (state.sockets && Object.keys(state.sockets).length > 0) {
    runtime.sockets = state.sockets
  }
  if (state.queue) runtime.queue = state.queue
  if (state.netNs) runtime.stackNetNs = state.netNs
}

/**
 * Service pids are only meaningful in the PID namespace that recorded them.
 * Keep earlier entries only if they were recorded in ours and still are the
 * same programs; this process's own children win.
 */
function mergedServicePids(prev: StackState | null): Record<string, number> {
  const out: Record<string, number> = {}
  if (prev && prev.pidNs && prev.pidNs === SELF_NS) {
    for (const [name, pid] of Object.entries(prev.servicePids ?? {})) {
      if (pid !== process.pid && pidMatches(pid, serviceNeedle(name))) out[name] = pid
    }
  }
  return { ...out, ...childPids() }
}

async function publishStackState(patch: Partial<Pick<StackState, 'status' | 'fulltextStarted'>> = {}): Promise<void> {
  if (runtime.stackRole !== 'owner') return
  const r = await withStackLock(() => {
    const prev = readState()
    const base = prev ? pruneMembers(prev) : null
    const peers = { ...(base?.peers ?? {}), [SELF_ID]: selfPeer() }
    writeState({
      version: 1,
      status: patch.status ?? prev?.status ?? 'ready',
      ownerPid: process.pid,
      ownerId: SELF_ID,
      peers,
      members: Object.values(peers).map((p) => p.pid),
      ports: runtime.ports,
      minio: runtime.minio,
      postgres: pgPort(),
      fulltextStarted: patch.fulltextStarted ?? runtime.fulltextStarted,
      fulltextWith: runtime.fulltextWith ?? prev?.fulltextWith,
      // Process records belong to the window that hosts the stack; an owner
      // in another window must not replace them with its own namespace.
      servicePids: hostsStack() ? mergedServicePids(prev) : (prev?.servicePids ?? {}),
      pidNs: hostsStack() ? SELF_NS : prev?.pidNs,
      netNs: runtime.stackNetNs ?? prev?.netNs,
      startedAt: prev?.startedAt ?? new Date().toISOString(),
      sockets: Object.keys(runtime.sockets).length ? runtime.sockets : prev?.sockets,
      queue: runtime.queue ?? prev?.queue
    })
  })
  if (!r.ok) console.error('[huly] could not publish stack state (lock busy)')
}

// ------------------------------------------------------ attach or claim ---

/** Previous (dead-owner) stack state seen when this process claimed the stack. */
let staleState: StackState | null = null

/**
 * Attach to a running shared stack, wait for an owner that is (re)starting
 * it, or claim it. Liveness of other adapters comes from heartbeats, not pids
 * (pids are per-window PID namespaces on Dopame): two windows can no longer
 * both decide they are the owner, and members whose owner vanished no longer
 * wait for each other forever.
 */
async function attachOrClaimStack(): Promise<'attach' | 'claim'> {
  const deadline = Date.now() + 600_000
  let lastWaitLog = 0
  while (Date.now() < deadline) {
    const r = await withStackLock(async (): Promise<'attach' | 'claim' | 'wait'> => {
      let state = readState()
      if (state) state = pruneMembers(state)
      const probe =
        state && state.status === 'ready'
          ? await probeCoreServices(state.ports, state.postgres, state.minio.api, state.sockets)
          : null
      if (state && probe?.ok) {
        state.peers = { ...(state.peers ?? {}), [SELF_ID]: selfPeer() }
        if (!ownerAlive(state)) {
          state.ownerId = SELF_ID
          state.ownerPid = process.pid
        }
        state.members = Object.values(state.peers).map((p) => p.pid)
        writeState(state)
        applyStackState(state)
        return 'attach'
      }
      if (state && state.ownerId && state.ownerId !== SELF_ID && ownerAlive(state)) {
        // Another window owns the stack and is starting (or repairing) it.
        if (Date.now() - lastWaitLog > 30_000) {
          lastWaitLog = Date.now()
          console.log(
            '[huly] waiting for the owner adapter to finish starting the stack; other live adapters',
            otherLivePeers(state).length
          )
        }
        return 'wait'
      }
      if (state) {
        console.log('[huly] previous stack not attachable; status', state.status, 'missing', probe?.missing ?? 'not probed')
      }
      staleState = state
      writeState({
        version: 1,
        status: 'starting',
        ownerPid: process.pid,
        ownerId: SELF_ID,
        peers: { ...(state?.peers ?? {}), [SELF_ID]: selfPeer() },
        members: [process.pid],
        ports: runtime.ports,
        minio: runtime.minio,
        postgres: 0,
        fulltextStarted: false,
        servicePids: {},
        pidNs: SELF_NS,
        netNs: SELF_NETNS || undefined,
        startedAt: new Date().toISOString()
      })
      return 'claim'
    }, 8_000)
    if (r.ok && r.value !== 'wait') return r.value
    await sleep(r.ok ? 1_000 : 300)
  }
  throw new Error('timed out waiting for another Huly window to finish starting the bundled services')
}

async function abandonClaim(): Promise<void> {
  await withStackLock(() => {
    const state = readState()
    if (state && state.ownerId === SELF_ID && state.status === 'starting') removeState()
  }, 3_000)
}

// ------------------------------------------------- heartbeat & watchdog ---

let watchTimer: ReturnType<typeof setInterval> | null = null
let tickBusy = false
let lastCfgMtime = 0
let stackMisses = 0
let retryAt = 0
let retryDelay = 30_000

async function heartbeat(): Promise<void> {
  await withStackLock(() => {
    const raw = readState()
    if (!raw) return
    const state = pruneMembers(raw)
    state.peers = { ...(state.peers ?? {}), [SELF_ID]: selfPeer() }
    if (runtime.stackRole === 'owner' && state.ownerId !== SELF_ID) {
      if (!ownerAlive(state)) {
        state.ownerId = SELF_ID
        state.ownerPid = process.pid
      } else {
        console.warn('[huly] another adapter took over the stack; continuing as member')
        runtime.stackRole = 'member'
      }
    } else if (runtime.stackRole === 'member' && runtime.stackReady && state.status === 'ready' && !ownerAlive(state)) {
      // The owner window closed. Take over the owner duties (queue restarts,
      // fulltext, health watch) so the remaining windows keep working.
      console.log('[huly] owner adapter is gone; this adapter takes over as owner')
      state.ownerId = SELF_ID
      state.ownerPid = process.pid
      runtime.stackRole = 'owner'
    }
    state.members = Object.values(state.peers).map((p) => p.pid)
    writeState(state)
  }, 3_000)
}

/** Pick up Redpanda/ES addresses saved from another window's setup page. */
function reloadConfigIfChanged(): void {
  const m = configMtime()
  if (!m || m === lastCfgMtime) return
  lastCfgMtime = m
  try {
    const next = loadConfig()
    if (next.redpanda !== runtime.cfg.redpanda || next.elasticsearch !== runtime.cfg.elasticsearch) {
      console.log('[huly] config.json changed: redpanda', next.redpanda, 'elasticsearch', next.elasticsearch)
    }
    runtime.cfg = next
  } catch (err) {
    console.error('[huly] could not reload config.json', errText(err))
  }
}

/**
 * Self-healing for every adapter:
 *  - owner: (re)start fulltext / queue services when the on-site services
 *    become reachable or their addresses change;
 *  - any attached adapter: if the shared stack stays unreachable (e.g. the
 *    owner window was closed and acdes ended its sandbox with all services)
 *    and this adapter is not itself running the database, claim and start a
 *    fresh stack;
 *  - not started (error): retry with backoff instead of staying broken until
 *    the window is reopened.
 */
async function tick(): Promise<void> {
  if (tickBusy) return
  tickBusy = true
  try {
    await heartbeat()
    warnTaskBudget()
    reloadConfigIfChanged()
    if (runtime.stackRole === 'owner' && runtime.stackReady) await maybeStartFulltext()
    if (runtime.stackRole !== 'none' && runtime.stackReady) {
      const bundled = await refreshBundledStatus(true)
      if (bundled.ready) {
        stackMisses = 0
      } else if (!childRunning('postgres') && !restartPending('postgres')) {
        stackMisses++
        console.warn('[huly] shared stack unreachable (', bundled.missing.join(','), ') check', stackMisses)
        if (stackMisses >= 3) {
          stackMisses = 0
          restartStack('shared stack unreachable')
        }
      }
    } else if (runtime.stackRole === 'none' && runtime.stackError && Date.now() >= retryAt) {
      restartStack('retry after error')
    }
  } catch (err) {
    console.error('[huly] watchdog tick failed', err)
  } finally {
    tickBusy = false
  }
}

function restartStack(why: string): void {
  console.log('[huly] (re)starting stack:', why)
  runtime.stackRole = 'none'
  runtime.stackReady = false
  runtime.stackError = null
  bundledCache = null
  runtime.ready = startStack().catch((err) => {
    console.error('[huly] failed to start stack', errText(err))
  })
}

function startWatch(): void {
  if (watchTimer) return
  watchTimer = setInterval(() => void tick(), HEARTBEAT_MS)
}

// ------------------------------------------------------------ startStack ---

export async function startStack(): Promise<void> {
  let claimed = false
  try {
    mkdirSync(dataDir(), { recursive: true })
    runtime.cfg = loadConfig()
    lastCfgMtime = configMtime()
    startWatch()
    const decision = await attachOrClaimStack()
    if (decision === 'attach') {
      const attached = readState()
      runtime.stackRole = attached && attached.ownerId === SELF_ID ? 'owner' : 'member'
      console.log(
        '[huly] attaching to existing stack',
        'role',
        runtime.stackRole,
        'adapter',
        SELF_ID,
        'postgres port',
        pgPort(),
        'ports',
        runtime.ports,
        'minio',
        runtime.minio
      )
      if (!runtime.fulltextWith && runtime.fulltextStarted) {
        runtime.fulltextWith = { redpanda: runtime.cfg.redpanda, elasticsearch: runtime.cfg.elasticsearch }
      }
      if (!runtime.sockets || !Object.keys(runtime.sockets).length) {
        runtime.sockets = attached?.sockets ?? currentSocketMap()
      }
      if (runtime.stackRole === 'owner') {
        try {
          runtime.sockets = await ensureUnixBridges(runtime.ports, pgPort(), runtime.minio)
          await publishStackState({ status: 'ready' })
        } catch (err) {
          console.error('[huly] unix bridges on attach', err)
        }
      }
      runtime.stackReady = true
      runtime.stackError = null
      retryDelay = 30_000
      await externalStatus(true)
      void maybeStartFulltext()
      return
    }

    claimed = true
    runtime.stackRole = 'owner'
    runtime.stackError = null
    runtime.stackNetNs = SELF_NETNS || null
    if (listChildren().length > 0) {
      // Re-claim after our own stack broke: never run two sets of services.
      stopAll('SIGTERM')
      for (let i = 0; i < 50 && listChildren().length > 0; i++) await sleep(200)
      stopAll('SIGKILL')
    }
    await allocatePorts()
    const databasePort = await freePort()
    console.log('[huly] data dir', dataDir())
    console.log('[huly] stack role owner adapter', SELF_ID, 'pid', process.pid, 'pidns', SELF_NS)
    console.log('[huly] ports', runtime.ports, 'minio', runtime.minio, 'postgres', databasePort)
    const reaped = await reapStaleStack(staleState)
    staleState = null
    if (reaped.reusePostgresPort) {
      setPgPort(reaped.reusePostgresPort)
    } else {
      await initAndStartPostgres(databasePort)
    }
    await waitPostgres()
    await startMinio(runtime.cfg, runtime.minio)
    const status = await externalStatus(true)
    runtime.queue = { broker: runtime.cfg.redpanda, ok: status.redpanda.ok }
    runtime.fulltextStarted = false
    runtime.fulltextWith = null
    await startCoreServices(runtime.cfg, runtime.ports, runtime.minio)
    runtime.sockets = await ensureUnixBridges(runtime.ports, pgPort(), runtime.minio, { force: true })
    runtime.stackReady = true
    runtime.stackError = null
    retryDelay = 30_000
    await publishStackState({ status: 'ready' })
    void maybeStartFulltext()
  } catch (err) {
    if (claimed) {
      stopAll('SIGTERM')
      await abandonClaim()
    }
    runtime.stackRole = 'none'
    runtime.stackReady = false
    runtime.stackError = errText(err)
    retryAt = Date.now() + retryDelay
    retryDelay = Math.min(retryDelay * 2, 300_000)
    console.error('[huly] bundled stack failed to start', runtime.stackError)
    throw err
  }
}

export type BundledStatus = {
  ready: boolean
  starting: boolean
  error: string | null
  probes: CoreProbeResult['probes'] | Record<string, never>
  missing: string[]
}

let bundledCache: { key: string; at: number; value: BundledStatus } | null = null
let bundledInflight: { key: string; promise: Promise<BundledStatus> } | null = null

function bundledKey(): string {
  return JSON.stringify([runtime.ports, pgPort(), runtime.minio.api, runtime.sockets, runtime.stackError])
}

/**
 * Live readiness of required bundled services, probed with unhooked
 * python3 in this process's netns / via the shared sockets, using the current
 * port map from stack-state.json when the on-disk stack is marked ready.
 *
 * Cached (2 s when ready, 1 s otherwise) and shared between concurrent
 * callers: it runs on every proxied request, and used to cost 9 synchronous
 * python3 spawns each time, freezing all traffic of the window.
 *
 * On-site Redpanda / Elasticsearch are not part of this check.
 */
export async function refreshBundledStatus(force = false): Promise<BundledStatus> {
  if (runtime.stackRole !== 'owner') {
    const state = readState()
    if (state?.status === 'ready' && state.postgres && state.ports?.front && state.minio?.api) {
      applyStackState(state)
    }
  }
  const key = bundledKey()
  if (!force && bundledCache && bundledCache.key === key) {
    const ttl = bundledCache.value.ready ? 2_000 : 1_000
    if (Date.now() - bundledCache.at < ttl) return bundledCache.value
  }
  if (bundledInflight && bundledInflight.key === key) return bundledInflight.promise
  const promise = computeBundledStatus()
  bundledInflight = { key, promise }
  try {
    const value = await promise
    bundledCache = { key, at: Date.now(), value }
    return value
  } finally {
    if (bundledInflight?.promise === promise) bundledInflight = null
  }
}

async function computeBundledStatus(): Promise<BundledStatus> {
  const ports = runtime.ports
  const postgres = pgPort()
  const minioApi = runtime.minio.api
  if (!postgres || !ports.front || !ports.account || !ports.transactor || !minioApi) {
    const error = (runtime.stackError || '').trim() || null
    return {
      ready: false,
      starting: !error,
      error,
      probes: {},
      missing: ['ports']
    }
  }
  const result = await probeCoreServices(ports, postgres, minioApi, runtime.sockets)
  if (result.ok) {
    return {
      ready: true,
      starting: false,
      error: null,
      probes: result.probes,
      missing: []
    }
  }
  const error = (runtime.stackError || '').trim() || null
  return {
    ready: false,
    starting: !error,
    error,
    probes: result.probes,
    missing: result.missing
  }
}

export async function refreshExternal(): Promise<ExternalStatus> {
  await maybeStartFulltext()
  return externalStatus()
}

/**
 * Validate before saving: an invalid address used to be written to
 * config.json first and then throw from every status check, which left the
 * app unopenable until config.json was edited by hand.
 */
export async function updateExternalConfig(input: { redpanda?: unknown; elasticsearch?: unknown }): Promise<AppConfig> {
  const next = { ...runtime.cfg }
  if (typeof input.redpanda === 'string' && input.redpanda.trim()) {
    parseRedpanda(input.redpanda)
    next.redpanda = input.redpanda.trim()
  }
  if (typeof input.elasticsearch === 'string' && input.elasticsearch.trim()) {
    parseElasticsearch(input.elasticsearch)
    next.elasticsearch = input.elasticsearch.trim().replace(/\/$/, '')
  }
  runtime.cfg = next
  saveConfig(next)
  lastCfgMtime = configMtime()
  if (runtime.queue?.stale) runtime.queue = { broker: runtime.queue.broker, ok: runtime.queue.ok }
  queueRetryAt = 0
  fulltextRetryAt = 0
  await externalStatus(true)
  await maybeStartFulltext()
  return runtime.cfg
}

async function wantsSetup(url: URL, bundled: BundledStatus): Promise<boolean> {
  // Hide enter-app only when required bundled services are not actually up.
  // Unreachable on-site Redpanda/ES must not be classified as 随包服务尚未就绪.
  if (!bundled.ready) return true
  if (url.searchParams.get('huly_enter') === '1') return false
  const status = await externalStatus()
  return !(status.redpanda.ok && status.elasticsearch.ok)
}

function htmlHeaders(): HeadersInit {
  return { 'content-type': 'text/html; charset=utf-8' }
}

function decodeProxiedBody(res: Response, buf: Buffer): Buffer {
  const enc = (res.headers.get('content-encoding') || '').toLowerCase()
  if (enc.includes('gzip')) {
    try {
      return Buffer.from(gunzipSync(buf))
    } catch {
      return buf
    }
  }
  return buf
}

function isBareLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'
}

function originOf(value: string | null): URL | null {
  if (!value) return null
  try {
    const u = new URL(value)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

/**
 * Origin the webview can actually reach for browser-side URLs in /config.json.
 *
 * The official acdes webview forwards page requests to this adapter with
 * `Host: localhost` (no port). Echoing that gives `http://localhost/_accounts`,
 * which acdes maps to port 80 (`80.sock`) — nothing listens there, so sign-up
 * failed with "Failed to fetch". A bare loopback Host is therefore never used:
 * prefer X-Forwarded-Host, then the page's Origin/Referer, then the public
 * origin the pages are served from (http://acde.local by default).
 */
export function clientOrigins(req: Request): { http: string; ws: string } {
  const forwardedHost = (req.headers.get('x-forwarded-host') || '').split(',')[0].trim()
  const forwardedProto = (req.headers.get('x-forwarded-proto') || '').split(',')[0].trim()
  const hostHeader = (req.headers.get('host') || '').trim()
  let proto = forwardedProto || 'http'
  let host = forwardedHost || hostHeader
  if (!host || isBareLoopbackHost(host)) {
    const page = originOf(req.headers.get('origin')) || originOf(req.headers.get('referer'))
    if (page && !isBareLoopbackHost(page.host)) {
      host = page.host
      proto = page.protocol.replace(/:$/, '')
    } else {
      const pub = new URL(publicOrigin())
      host = pub.host
      proto = pub.protocol.replace(/:$/, '')
    }
  }
  const http = `${proto}://${host}`
  const ws = proto === 'https' ? `wss://${host}` : `ws://${host}`
  return { http, ws }
}

async function rewriteClientConfig(req: Request, res: Response): Promise<Response> {
  if (res.status !== 200) return res
  const raw = decodeProxiedBody(res, Buffer.from(await res.arrayBuffer()))
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
  } catch {
    const headers = new Headers(res.headers)
    headers.delete('content-encoding')
    headers.delete('content-length')
    return new Response(raw, { status: res.status, headers })
  }
  const { http, ws } = clientOrigins(req)
  data.ACCOUNTS_URL = `${http}/_accounts`
  data.REKONI_URL = `${http}/_rekoni`
  data.STATS_URL = `${http}/_stats`
  data.COLLABORATOR_URL = `${ws}/_collaborator`
  data.TRANSACTOR_OVERRIDE = `${ws}/_transactor`
  data.UPLOAD_URL = '/files'
  if (typeof data.FILES_URL !== 'string' || !data.FILES_URL.startsWith('/')) {
    data.FILES_URL = '/files/:workspace/:filename?file=:blobId&workspace=:workspace'
  }
  data.GMAIL_URL = `${http}/_gmail`
  data.CALENDAR_URL = `${http}/_calendar`
  data.TELEGRAM_URL = `${http}/_telegram`
  const body = JSON.stringify(data)
  const headers = new Headers(res.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  headers.delete('etag')
  headers.set('content-type', 'application/json; charset=utf-8')
  headers.set('cache-control', 'no-store')
  return new Response(body, { status: 200, headers })
}

async function maybeInjectFrontHtml(req: Request, res: Response): Promise<Response> {
  const url = new URL(req.url)
  if (url.pathname === '/config.json') return rewriteClientConfig(req, res)
  const ct = res.headers.get('content-type') || ''
  if (!ct.includes('text/html')) return res
  const buf = decodeProxiedBody(res, Buffer.from(await res.arrayBuffer()))
  const raw = new TextDecoder().decode(buf)
  const status = await externalStatus()
  const banner = !(status.redpanda.ok && status.elasticsearch.ok) ? bannerSnippet(status) : ''
  const html = prepareFrontHtml(raw, banner)
  const headers = new Headers(res.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.delete('content-md5')
  headers.delete('etag')
  headers.set('content-type', 'text/html; charset=utf-8')
  return new Response(html, { status: res.status, statusText: res.statusText, headers })
}

export function createFetch(serverRef: { current: ReturnType<typeof Bun.serve> | null }) {
  const handlers = wsHandlers()
  return {
    websocket: handlers,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url)
      if (url.pathname === '/__huly/api/status' || url.pathname === '/api/status') {
        const [bundled, status] = await Promise.all([refreshBundledStatus(), refreshExternal()])
        const payload: Record<string, unknown> = {
          version: HULY_TAG,
          dataDir: dataDir(),
          ports: runtime.ports,
          minio: { api: runtime.minio.api },
          postgres: pgPort(),
          stackRole: runtime.stackRole,
          stackReady: bundled.ready,
          stackError: bundled.error,
          stackStarting: bundled.starting,
          bundled,
          external: status,
          fulltextStarted: runtime.fulltextStarted,
          queue: runtime.queue,
          tasks: taskUsage(),
          sockets: runtime.sockets,
          adapter: { id: SELF_ID, pid: process.pid, pidNs: SELF_NS, netNs: SELF_NETNS, hostsStack: hostsStack() },
          stackNetNs: runtime.stackNetNs
        }
        return Response.json(payload)
      }
      if (url.pathname === '/__huly/enter' || url.pathname === '/__huly/enter/') {
        // In-process document (text/html). Used by the setup link, keyboard
        // Enter, and `acdes open --app huly /__huly/enter`. Never proxyHttp.
        const [bundled, status] = await Promise.all([refreshBundledStatus(), refreshExternal()])
        if (!bundled.ready) {
          return new Response(enterWaitPageHtml(), { headers: htmlHeaders() })
        }
        const banner = !(status.redpanda.ok && status.elasticsearch.ok) ? bannerSnippet(status) : ''
        return new Response(preparedEnterHtml(banner), {
          headers: { ...htmlHeaders(), 'cache-control': 'no-store' }
        })
      }
      if (url.pathname === '/__huly/api/enter-html' && req.method === 'GET') {
        const [bundled, status] = await Promise.all([refreshBundledStatus(), refreshExternal()])
        if (!bundled.ready) {
          return new Response(bundled.error || 'bundled services are not ready', {
            status: 503,
            headers: { 'content-type': 'text/plain; charset=utf-8' }
          })
        }
        const banner = !(status.redpanda.ok && status.elasticsearch.ok) ? bannerSnippet(status) : ''
        return new Response(preparedEnterHtml(banner), {
          headers: { ...htmlHeaders(), 'cache-control': 'no-store' }
        })
      }
      if (url.pathname === '/__huly/api/config' && req.method === 'POST') {
        try {
          const body = (await req.json()) as { redpanda?: unknown; elasticsearch?: unknown }
          const cfg = await updateExternalConfig(body && typeof body === 'object' ? body : {})
          const [bundled, status] = await Promise.all([refreshBundledStatus(true), externalStatus()])
          return Response.json({
            ok: true,
            config: { redpanda: cfg.redpanda, elasticsearch: cfg.elasticsearch },
            stackReady: bundled.ready,
            stackError: bundled.error,
            stackStarting: bundled.starting,
            bundled,
            external: status
          })
        } catch (err) {
          return new Response(err instanceof Error ? err.message : String(err), { status: 400 })
        }
      }
      if (url.pathname === '/__huly/setup' || url.pathname === '/__huly/setup/') {
        const [bundled, status] = await Promise.all([refreshBundledStatus(), refreshExternal()])
        return new Response(setupPageHtml(runtime.cfg, status, {
          stackReady: bundled.ready,
          stackError: bundled.error,
          stackStarting: bundled.starting
        }), {
          headers: htmlHeaders()
        })
      }

      const bundled = await refreshBundledStatus()
      const entering = url.searchParams.get('huly_enter') === '1'
      const isEntry = req.method === 'GET' &&
        (url.pathname === '/' || url.pathname === '/index.html')
      if (!bundled.ready && req.method === 'GET' && !isWebSocketRequest(req)) {
        // Do not proxy to a mid-restart / not-yet-listening front.
        // Only the document entry may render setup/wait HTML; asset/API GETs
        // must not be rewritten into the setup page (wrong Content-Type).
        if (!isEntry) {
          return new Response('bundled services not ready', { status: 503 })
        }
        if (entering) {
          return new Response(enterWaitPageHtml(), { headers: htmlHeaders() })
        }
        const status = await refreshExternal()
        return new Response(setupPageHtml(runtime.cfg, status, {
          stackReady: bundled.ready,
          stackError: bundled.error,
          stackStarting: bundled.starting
        }), {
          headers: htmlHeaders()
        })
      }

      await runtime.ready

      if (isEntry && !isWebSocketRequest(req) && (await wantsSetup(url, bundled))) {
        const status = await refreshExternal()
        const latest = await refreshBundledStatus()
        if (await wantsSetup(url, latest)) {
          return new Response(setupPageHtml(runtime.cfg, status, {
            stackReady: latest.ready,
            stackError: latest.error,
            stackStarting: latest.starting
          }), {
            headers: htmlHeaders()
          })
        }
      }

      const table = routesFor(runtime.ports, runtime.sockets)
      const target = table.match(url.pathname)
      if (isWebSocketRequest(req)) {
        const server = serverRef.current
        if (!server) return new Response('server not ready', { status: 503 })
        if (await attachWsProxy(server, req, target)) return undefined as unknown as Response
        return new Response('websocket upstream unavailable', { status: 502 })
      }
      const res = await proxyHttp(req, target)
      if (target.name === 'front' && req.method === 'GET') {
        return maybeInjectFrontHtml(req, res)
      }
      return res
    }
  }
}


export function shutdown(): void {
  if (watchTimer) clearInterval(watchTimer)
  watchTimer = null
  setShuttingDown()
  resignFromStack()
}

/**
 * Leave the shared stack. Runs from a signal handler, so it is synchronous.
 * The stack (state + services) is kept whenever another adapter is alive or
 * the stack is ready, so the next window can attach instead of restarting
 * PostgreSQL; only a half-started stack of ours is torn down.
 */
function resignFromStack(): void {
  const got = acquireMutex(3_000)
  if (!got) {
    // Never read-modify-write the shared state without the lock. Our heartbeat
    // simply expires and the other adapters prune us within PEER_TTL_MS.
    console.error('[huly] could not take the stack lock on shutdown; leaving shared state untouched')
    return
  }
  let stopShared = false
  let inherited: Record<string, number> = {}
  try {
    const raw = readState()
    if (!raw) {
      stopShared = listChildren().length > 0
    } else {
      const state = pruneMembers(raw)
      const peers = { ...(state.peers ?? {}) }
      delete peers[SELF_ID]
      state.peers = peers
      state.members = Object.values(peers).map((p) => p.pid)
      if (state.ownerId === SELF_ID) {
        state.ownerId = undefined
        state.ownerPid = 0
      }
      const others = otherLivePeers(state)
      if (others.length > 0) {
        writeState(state)
        console.log('[huly] stack still in use by', others.length, 'other adapter(s); leaving shared services running')
      } else if (state.status === 'ready') {
        // Official acdes restarts this adapter on page reload. Keep the
        // bundled stack and port map so the next process can attach instead
        // of reallocating ports and restarting PostgreSQL.
        writeState(state)
        console.log('[huly] last adapter leaving; bundled services kept for reattach')
      } else {
        if (state.pidNs && state.pidNs === SELF_NS) inherited = state.servicePids || {}
        removeState()
        stopShared = true
      }
    }
  } finally {
    releaseMutex()
  }

  if (!stopShared) return
  if (listChildren().length > 0) {
    stopAll('SIGTERM')
    return
  }
  for (const [name, pid] of Object.entries(inherited)) {
    if (signalIfMatches(pid, serviceNeedle(name), 'SIGTERM')) console.log('[huly] stopping', name, 'pid', pid)
  }
}
