import type { Server } from 'bun'
import type { ServicePorts } from './services.ts'

export type RouteTarget = { name: string; port: number; stripPrefix?: string; websocket?: boolean }

export function routesFor(ports: ServicePorts): { match: (path: string) => RouteTarget | null } {
  const list: Array<{ prefix?: string; regex?: RegExp; target: RouteTarget }> = [
    { prefix: '/_accounts', target: { name: 'account', port: ports.account, stripPrefix: '/_accounts' } },
    { prefix: '/_transactor', target: { name: 'transactor', port: ports.transactor, stripPrefix: '/_transactor', websocket: true } },
    { prefix: '/_collaborator', target: { name: 'collaborator', port: ports.collaborator, stripPrefix: '/_collaborator', websocket: true } },
    { prefix: '/_rekoni', target: { name: 'rekoni', port: ports.rekoni, stripPrefix: '/_rekoni' } },
    { prefix: '/_stats', target: { name: 'stats', port: ports.stats, stripPrefix: '/_stats' } },
    { regex: /^\/eyJ/, target: { name: 'transactor', port: ports.transactor, websocket: true } }
  ]
  return {
    match(path: string) {
      for (const item of list) {
        if (item.prefix && (path === item.prefix || path.startsWith(item.prefix + '/') || path.startsWith(item.prefix + '?'))) {
          return item.target
        }
        if (item.regex && item.regex.test(path)) return item.target
      }
      return { name: 'front', port: ports.front }
    }
  }
}

function targetPath(url: URL, target: RouteTarget): string {
  let path = url.pathname
  if (target.stripPrefix) {
    if (path === target.stripPrefix) path = '/'
    else if (path.startsWith(target.stripPrefix)) path = path.slice(target.stripPrefix.length) || '/'
  }
  return path + url.search
}

const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'http2-settings',
  'host'
])

function forwardHeaders(src: Headers, host: string): Headers {
  const h = new Headers()
  src.forEach((value, key) => {
    if (HOP.has(key.toLowerCase())) return
    h.set(key, value)
  })
  h.set('host', host)
  h.set('x-forwarded-host', src.get('host') ?? 'acde.local')
  h.set('x-forwarded-proto', 'http')
  return h
}

export async function proxyHttp(req: Request, target: RouteTarget): Promise<Response> {
  const url = new URL(req.url)
  const path = targetPath(url, target)
  const dest = `http://127.0.0.1:${target.port}${path}`
  const headers = forwardHeaders(req.headers, `127.0.0.1:${target.port}`)
  const init: RequestInit = {
    method: req.method,
    headers,
    redirect: 'manual'
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body
    // @ts-expect-error duplex is required to stream a request body in fetch
    init.duplex = 'half'
  }
  try {
    const res = await fetch(dest, init)
    const out = new Headers()
    res.headers.forEach((value, key) => {
      if (HOP.has(key.toLowerCase())) return
      out.append(key, value)
    })
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return new Response(`upstream ${target.name} unavailable: ${msg}`, {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    })
  }
}

export type WsData = { target: string; headers: Record<string, string>; protocol?: string }

export function isWebSocketRequest(req: Request): boolean {
  const upgrade = req.headers.get('upgrade')
  return !!upgrade && upgrade.toLowerCase() === 'websocket'
}

export function wsTargetUrl(req: Request, target: RouteTarget): string {
  const url = new URL(req.url)
  return `ws://127.0.0.1:${target.port}${targetPath(url, target)}`
}

export function attachWsProxy(server: Server, req: Request, target: RouteTarget): boolean {
  const headers: Record<string, string> = {}
  const pass = ['cookie', 'authorization', 'sec-websocket-protocol', 'user-agent', 'origin']
  for (const name of pass) {
    const v = req.headers.get(name)
    if (v) headers[name] = v
  }
  const protocol = req.headers.get('sec-websocket-protocol') || undefined
  const data: WsData = { target: wsTargetUrl(req, target), headers, protocol }
  return server.upgrade(req, { data })
}

type WsBox = {
  data: WsData
  send: (d: string | ArrayBuffer | Uint8Array) => void
  close: (code?: number, reason?: string) => void
  _peer?: WebSocket
  _buf?: Array<string | ArrayBuffer | Uint8Array>
}

export function wsHandlers() {
  return {
    open(ws: WsBox) {
      ws._buf = []
      const opts: { headers?: Record<string, string>; protocols?: string | string[] } = {
        headers: ws.data.headers
      }
      if (ws.data.protocol) opts.protocols = ws.data.protocol.split(',').map((s) => s.trim())
      const peer = new WebSocket(ws.data.target, opts)
      ws._peer = peer
      peer.binaryType = 'arraybuffer'
      peer.addEventListener('open', () => {
        for (const m of ws._buf ?? []) {
          try { peer.send(m) } catch { /* ignore */ }
        }
        ws._buf = []
      })
      peer.addEventListener('message', (ev) => {
        try {
          ws.send(ev.data as ArrayBuffer | string)
        } catch {
          // ignore
        }
      })
      peer.addEventListener('close', (ev) => {
        try {
          ws.close(ev.code, ev.reason)
        } catch {
          // ignore
        }
      })
      peer.addEventListener('error', () => {
        try {
          ws.close(1011, 'upstream error')
        } catch {
          // ignore
        }
      })
    },
    message(ws: WsBox, message: string | ArrayBuffer | Uint8Array) {
      const peer = ws._peer
      if (!peer || peer.readyState !== WebSocket.OPEN) {
        ws._buf = ws._buf ?? []
        ws._buf.push(message)
        return
      }
      peer.send(message)
    },
    close(ws: WsBox, _code: number, _reason: string) {
      try {
        ws._peer?.close()
      } catch {
        // ignore
      }
    }
  }
}
