import { loadConfig, saveConfig, type AppConfig } from './config.ts'
import { checkExternal, type ExternalStatus } from './health.ts'
import { freePort } from './ports.ts'
import { initAndStartPostgres, waitPostgres, pgPort, setPgPort } from './postgres.ts'
import { startMinio, type MinioPorts } from './minio.ts'
import {
  startCoreServices,
  startFulltext,
  stopFulltext,
  type ServicePorts
} from './services.ts'
import { listChildren, stopAll } from './proc.ts'
import {
  acquireMutex,
  isPidAlive,
  probeCoreServices,
  pruneMembers,
  readState,
  releaseMutex,
  removeState,
  stackServicesAlive,
  tcpOpen,
  writeState,
  type CoreProbeResult,
  type StackState
} from './stack-lock.ts'
import { routesFor, proxyHttp, isWebSocketRequest, attachWsProxy, wsHandlers } from './proxy.ts'
import { setupPageHtml, bannerSnippet, enterWaitPageHtml } from './setup-page.ts'
import { prepareFrontHtml, preparedEnterHtml } from './front-html.ts'
import { dataDir, HULY_TAG } from './paths.ts'
import { currentSocketMap, ensureUnixBridges } from './unix-bridge.ts'
import { mkdirSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

export type Runtime = {
  cfg: AppConfig
  ports: ServicePorts
  minio: MinioPorts
  status: ExternalStatus
  fulltextStarted: boolean
  /** owner starts postgres/services; member only proxies to that stack. */
  stackRole: 'none' | 'owner' | 'member'
  /** True only after this process has finished attach-or-start. */
  stackReady: boolean
  /** Set when startStack fails (e.g. bundled PostgreSQL did not start). */
  stackError: string | null
  /** Shared AF_UNIX sockets for bundled services (cross-netns). */
  sockets: Record<string, string>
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
  stackRole: 'none',
  stackReady: false,
  stackError: null,
  sockets: {},
  ready: Promise.resolve()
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

async function maybeStartFulltext(): Promise<void> {
  runtime.status = await checkExternal(runtime.cfg)
  if (runtime.stackRole === 'member' || !runtime.stackReady) return
  if (runtime.status.redpanda.ok && runtime.status.elasticsearch.ok && !runtime.fulltextStarted) {
    try {
      await startFulltext(runtime.cfg, runtime.ports, runtime.minio)
      runtime.fulltextStarted = true
      console.log('[huly] fulltext started')
      publishStackState({ status: 'ready', fulltextStarted: true })
    } catch (err) {
      console.error('[huly] fulltext failed to start', err)
    }
  }
}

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
  if (state.sockets && Object.keys(state.sockets).length > 0) {
    runtime.sockets = state.sockets
  }
}

function publishStackState(patch: Partial<Pick<StackState, 'status' | 'fulltextStarted'>> = {}): void {
  if (runtime.stackRole !== 'owner') return
  if (!acquireMutex(3_000)) {
    console.error('[huly] could not publish stack state (lock busy)')
    return
  }
  try {
    const prev = readState()
    const members = prev ? pruneMembers(prev).members : []
    if (!members.includes(process.pid)) members.push(process.pid)
    writeState({
      version: 1,
      status: patch.status ?? prev?.status ?? 'ready',
      ownerPid: process.pid,
      members,
      ports: runtime.ports,
      minio: runtime.minio,
      postgres: pgPort(),
      fulltextStarted: patch.fulltextStarted ?? runtime.fulltextStarted,
      servicePids: childPids(),
      startedAt: prev?.startedAt ?? new Date().toISOString(),
      sockets: Object.keys(runtime.sockets).length ? runtime.sockets : prev?.sockets
    })
  } finally {
    releaseMutex()
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function attachOrClaimStack(): Promise<'attach' | 'claim'> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (!acquireMutex(3_000)) {
      await sleep(200)
      continue
    }
    let waitForOwner = false
    try {
      let state = readState()
      if (state) state = pruneMembers(state)
      if (state && (await stackServicesAlive(state))) {
        if (!state.members.includes(process.pid)) state.members.push(process.pid)
        if (!isPidAlive(state.ownerPid)) state.ownerPid = process.pid
        writeState(state)
        applyStackState(state)
        return 'attach'
      }
      const livePids = state
        ? [state.ownerPid, ...state.members].filter((pid) => pid !== process.pid && isPidAlive(pid))
        : []
      if (livePids.length > 0) {
        // Another adapter already owns or is starting the stack. Do not init another pgdata.
        waitForOwner = true
      } else {
        writeState({
          version: 1,
          status: 'starting',
          ownerPid: process.pid,
          members: [process.pid],
          ports: runtime.ports,
          minio: runtime.minio,
          postgres: 0,
          fulltextStarted: false,
          servicePids: {},
          startedAt: new Date().toISOString()
        })
        return 'claim'
      }
    } finally {
      releaseMutex()
    }
    if (waitForOwner) await sleep(300)
  }
  throw new Error('timed out waiting to attach to or claim the Huly stack')
}

function abandonClaim(): void {
  if (!acquireMutex(3_000)) return
  try {
    const state = readState()
    if (state && state.ownerPid === process.pid && state.status === 'starting') {
      removeState()
    }
  } finally {
    releaseMutex()
  }
}

export async function startStack(): Promise<void> {
  mkdirSync(dataDir(), { recursive: true })
  runtime.cfg = loadConfig()
  const decision = await attachOrClaimStack()
  if (decision === 'attach') {
    const attached = readState()
    runtime.stackRole = attached && attached.ownerPid === process.pid ? 'owner' : 'member'
    console.log(
      '[huly] attaching to existing stack',
      'role',
      runtime.stackRole,
      'postgres',
      pgPort(),
      'ports',
      runtime.ports,
      'minio',
      runtime.minio
    )
    runtime.fulltextStarted =
      runtime.fulltextStarted && (await tcpOpen('127.0.0.1', runtime.ports.fulltext))
    if (!runtime.sockets || !Object.keys(runtime.sockets).length) {
      runtime.sockets = attached?.sockets ?? currentSocketMap()
    }
    if (runtime.stackRole === 'owner') {
      try {
        runtime.sockets = await ensureUnixBridges(runtime.ports, pgPort(), runtime.minio)
        publishStackState({ status: 'ready' })
      } catch (err) {
        console.error('[huly] unix bridges on attach', err)
      }
    }
    runtime.stackReady = true
    runtime.stackError = null
    runtime.status = await checkExternal(runtime.cfg)
    return
  }

  runtime.stackRole = 'owner'
  runtime.stackError = null
  try {
    await allocatePorts()
    const databasePort = await freePort()
    console.log('[huly] data dir', dataDir())
    console.log('[huly] stack role owner pid', process.pid)
    console.log('[huly] ports', runtime.ports, 'minio', runtime.minio, 'postgres', databasePort)
    initAndStartPostgres(databasePort)
    await waitPostgres()
    await startMinio(runtime.cfg, runtime.minio)
    await startCoreServices(runtime.cfg, runtime.ports, runtime.minio)
    runtime.sockets = await ensureUnixBridges(runtime.ports, pgPort(), runtime.minio)
    runtime.stackReady = true
    runtime.stackError = null
    await maybeStartFulltext()
    publishStackState({ status: 'ready' })
  } catch (err) {
    abandonClaim()
    runtime.stackRole = 'none'
    runtime.stackReady = false
    runtime.stackError = err instanceof Error ? err.message : String(err)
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

/**
 * Live readiness of required bundled services, probed with unhooked
 * python3 TCP in this process's netns, using the current port map from
 * stack-state.json when the on-disk stack is marked ready.
 *
 * On-site Redpanda / Elasticsearch are not part of this check.
 */
export async function refreshBundledStatus(): Promise<BundledStatus> {
  const state = readState()
  if (state?.status === 'ready' && state.postgres && state.ports?.front && state.minio?.api) {
    applyStackState(state)
  }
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
  const sockets = (state && state.sockets) || runtime.sockets
  if (sockets && Object.keys(sockets).length) runtime.sockets = sockets
  const result = await probeCoreServices(ports, postgres, minioApi, sockets)
  if (result.ok) {
    runtime.stackReady = true
    runtime.stackError = null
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
  return runtime.status
}

export async function updateExternalConfig(input: { redpanda?: string; elasticsearch?: string }): Promise<AppConfig> {
  if (input.redpanda) runtime.cfg.redpanda = input.redpanda.trim()
  if (input.elasticsearch) runtime.cfg.elasticsearch = input.elasticsearch.trim()
  saveConfig(runtime.cfg)
  if (runtime.stackRole !== 'member' && runtime.fulltextStarted) {
    stopFulltext()
    runtime.fulltextStarted = false
    await new Promise((r) => setTimeout(r, 500))
  }
  await maybeStartFulltext()
  return runtime.cfg
}

async function wantsSetup(url: URL, bundled: BundledStatus): Promise<boolean> {
  // Hide enter-app only when required bundled services are not actually up.
  // Unreachable on-site Redpanda/ES must not be classified as 随包服务尚未就绪.
  if (!bundled.ready) return true
  if (url.searchParams.get('huly_enter') === '1') return false
  return !(runtime.status.redpanda.ok && runtime.status.elasticsearch.ok)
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

function clientOrigins(req: Request): { http: string; ws: string } {
  const host = (req.headers.get('x-forwarded-host') || req.headers.get('host') || 'acde.local')
    .split(',')[0]
    .trim()
  const proto = (req.headers.get('x-forwarded-proto') || 'http').split(',')[0].trim()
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
  const banner = !(runtime.status.redpanda.ok && runtime.status.elasticsearch.ok)
    ? bannerSnippet(runtime.status)
    : ''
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
          sockets: runtime.sockets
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
        const body = (await req.json()) as { redpanda?: string; elasticsearch?: string }
        try {
          const cfg = await updateExternalConfig(body)
          const [bundled, status] = await Promise.all([refreshBundledStatus(), Promise.resolve(runtime.status)])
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
        if (attachWsProxy(server, req, target)) return undefined as unknown as Response
        return new Response('upgrade failed', { status: 400 })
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
  resignFromStack()
}

function resignFromStack(): void {
  const isMember = runtime.stackRole === 'member' && listChildren().length === 0
  const got = acquireMutex(3_000)
  let stopShared = !isMember
  let inherited: Record<string, number> = {}
  try {
    const raw = readState()
    const state = raw ? pruneMembers(raw) : null
    if (state) {
      state.members = state.members.filter((pid) => pid !== process.pid)
      if (state.members.length > 0) {
        stopShared = false
        writeState(state)
        console.log(
          '[huly] stack still in use by',
          state.members,
          '; leaving shared services running'
        )
      } else if (state.status === 'ready' && Object.keys(state.servicePids || {}).length > 0) {
        // Official acdes restarts this adapter on page reload. Keep the
        // bundled stack and port map in the sandbox netns so the next
        // process can attach instead of reallocating ports and hiding
        // enter-app behind a stale "尚未就绪" setup page.
        writeState({ ...state, members: [], ownerPid: 0 })
        stopShared = false
        console.log('[huly] last adapter leaving; bundled services kept for reattach')
      } else {
        inherited = state.servicePids || {}
        removeState()
        stopShared = true
      }
    }
  } finally {
    if (got) releaseMutex()
  }

  if (!stopShared) return
  if (listChildren().length > 0) {
    stopAll('SIGTERM')
    return
  }
  for (const [name, pid] of Object.entries(inherited)) {
    if (!isPidAlive(pid)) continue
    console.log('[huly] stopping', name, 'pid', pid)
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // ignore
    }
  }
}
