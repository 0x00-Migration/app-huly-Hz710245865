import { loadConfig, saveConfig, type AppConfig } from './config.ts'
import { checkExternal, type ExternalStatus } from './health.ts'
import { freePort } from './ports.ts'
import { initAndStartPostgres, waitPostgres, pgPort } from './postgres.ts'
import { startMinio, type MinioPorts } from './minio.ts'
import {
  startCoreServices,
  startFulltext,
  stopFulltext,
  type ServicePorts
} from './services.ts'
import { stopAll } from './proc.ts'
import { routesFor, proxyHttp, isWebSocketRequest, attachWsProxy, wsHandlers } from './proxy.ts'
import { setupPageHtml, bannerSnippet } from './setup-page.ts'
import { dataDir, HULY_TAG } from './paths.ts'
import { mkdirSync } from 'node:fs'

export type Runtime = {
  cfg: AppConfig
  ports: ServicePorts
  minio: MinioPorts
  status: ExternalStatus
  fulltextStarted: boolean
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
  if (runtime.status.redpanda.ok && runtime.status.elasticsearch.ok && !runtime.fulltextStarted) {
    try {
      await startFulltext(runtime.cfg, runtime.ports, runtime.minio)
      runtime.fulltextStarted = true
      console.log('[huly] fulltext started')
    } catch (err) {
      console.error('[huly] fulltext failed to start', err)
    }
  }
}

export async function startStack(): Promise<void> {
  mkdirSync(dataDir(), { recursive: true })
  runtime.cfg = loadConfig()
  await allocatePorts()
  const databasePort = await freePort()
  console.log('[huly] data dir', dataDir())
  console.log('[huly] ports', runtime.ports, 'minio', runtime.minio, 'postgres', databasePort)
  initAndStartPostgres(databasePort)
  await waitPostgres()
  await startMinio(runtime.cfg, runtime.minio)
  await startCoreServices(runtime.cfg, runtime.ports, runtime.minio)
  await maybeStartFulltext()
}

export async function refreshExternal(): Promise<ExternalStatus> {
  await maybeStartFulltext()
  return runtime.status
}

export async function updateExternalConfig(input: { redpanda?: string; elasticsearch?: string }): Promise<AppConfig> {
  if (input.redpanda) runtime.cfg.redpanda = input.redpanda.trim()
  if (input.elasticsearch) runtime.cfg.elasticsearch = input.elasticsearch.trim()
  saveConfig(runtime.cfg)
  if (runtime.fulltextStarted) {
    stopFulltext()
    runtime.fulltextStarted = false
    await new Promise((r) => setTimeout(r, 500))
  }
  await maybeStartFulltext()
  return runtime.cfg
}

function wantsSetup(url: URL): boolean {
  if (url.searchParams.get('huly_enter') === '1') return false
  return !(runtime.status.redpanda.ok && runtime.status.elasticsearch.ok)
}

const STACK_FIX_STYLE = `<style id="huly-dopame-stack-fix">
  /* Huly's login wallpaper is position:fixed; on Dopame it paints over the form
     and intercepts clicks. Keep the image behind the panel. */
  img.back-image { z-index: 0 !important; pointer-events: none !important; }
  .bg-image > picture { z-index: 0; pointer-events: none !important; }
  .panel-base, .form-content { position: relative !important; z-index: 2 !important; }
</style>`

async function maybeInjectFrontHtml(req: Request, res: Response): Promise<Response> {
  const ct = res.headers.get('content-type') || ''
  if (!ct.includes('text/html')) return res
  const buf = await res.arrayBuffer()
  let html = new TextDecoder().decode(buf)
  if (!html.includes('huly-dopame-stack-fix')) {
    if (html.includes('</head>')) {
      html = html.replace('</head>', STACK_FIX_STYLE + '</head>')
    } else if (html.includes('<body')) {
      html = html.replace(/<body[^>]*>/i, (m) => m + STACK_FIX_STYLE)
    } else {
      html = STACK_FIX_STYLE + html
    }
  }
  const banner = !(runtime.status.redpanda.ok && runtime.status.elasticsearch.ok)
    ? bannerSnippet(runtime.status)
    : ''
  if (banner && !html.includes('huly-dopame-banner')) {
    if (html.includes('<body')) {
      html = html.replace(/<body[^>]*>/i, (m) => m + banner)
    } else {
      html = banner + html
    }
  }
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
        const status = await refreshExternal()
        return Response.json({
          version: HULY_TAG,
          dataDir: dataDir(),
          ports: runtime.ports,
          minio: { api: runtime.minio.api },
          external: status,
          fulltextStarted: runtime.fulltextStarted
        })
      }
      if (url.pathname === '/__huly/api/config' && req.method === 'POST') {
        const body = (await req.json()) as { redpanda?: string; elasticsearch?: string }
        try {
          const cfg = await updateExternalConfig(body)
          return Response.json({ ok: true, config: { redpanda: cfg.redpanda, elasticsearch: cfg.elasticsearch } })
        } catch (err) {
          return new Response(err instanceof Error ? err.message : String(err), { status: 400 })
        }
      }
      if (url.pathname === '/__huly/setup' || url.pathname === '/__huly/setup/') {
        const status = await refreshExternal()
        return new Response(setupPageHtml(runtime.cfg, status), {
          headers: { 'content-type': 'text/html; charset=utf-8' }
        })
      }

      await runtime.ready

      if (url.pathname === '/' && wantsSetup(url) && req.method === 'GET' && !isWebSocketRequest(req)) {
        const status = await refreshExternal()
        if (wantsSetup(url)) {
          return new Response(setupPageHtml(runtime.cfg, status), {
            headers: { 'content-type': 'text/html; charset=utf-8' }
          })
        }
      }

      const table = routesFor(runtime.ports)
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
  stopAll('SIGTERM')
}
