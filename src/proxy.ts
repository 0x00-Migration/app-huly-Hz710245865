import type { Server } from 'bun'
import http from 'node:http'
import net from 'node:net'
import { existsSync } from 'node:fs'
import type { ServicePorts } from './services.ts'
import { localTcpPortForSocket } from './unix-bridge.ts'

export type RouteTarget = {
  name: string
  port: number
  socketPath?: string
  stripPrefix?: string
  websocket?: boolean
}

export type SocketMap = Record<string, string>

export function routesFor(
  ports: ServicePorts,
  sockets: SocketMap = {}
): { match: (path: string) => RouteTarget } {
  const sock = (name: string): string | undefined => sockets[name] || undefined
  const list: Array<{ prefix?: string; regex?: RegExp; target: RouteTarget }> = [
    { prefix: '/_accounts', target: { name: 'account', port: ports.account, socketPath: sock('account'), stripPrefix: '/_accounts' } },
    { prefix: '/_transactor', target: { name: 'transactor', port: ports.transactor, socketPath: sock('transactor'), stripPrefix: '/_transactor', websocket: true } },
    { prefix: '/_collaborator', target: { name: 'collaborator', port: ports.collaborator, socketPath: sock('collaborator'), stripPrefix: '/_collaborator', websocket: true } },
    { prefix: '/_rekoni', target: { name: 'rekoni', port: ports.rekoni, socketPath: sock('rekoni'), stripPrefix: '/_rekoni' } },
    { prefix: '/_stats', target: { name: 'stats', port: ports.stats, socketPath: sock('stats'), stripPrefix: '/_stats' } },
    { regex: /^\/eyJ/, target: { name: 'transactor', port: ports.transactor, socketPath: sock('transactor'), websocket: true } }
  ]
  return {
    match(path: string) {
      for (const item of list) {
        if (item.prefix && (path === item.prefix || path.startsWith(item.prefix + '/') || path.startsWith(item.prefix + '?'))) {
          return item.target
        }
        if (item.regex && item.regex.test(path)) return item.target
      }
      return { name: 'front', port: ports.front, socketPath: sock('front') }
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

function headersObject(src: Headers, host: string): Record<string, string> {
  const out: Record<string, string> = {}
  src.forEach((value, key) => {
    if (HOP.has(key.toLowerCase())) return
    out[key] = value
  })
  out.host = host
  out['x-forwarded-host'] = src.get('x-forwarded-host') || src.get('host') || 'acde.local'
  out['x-forwarded-proto'] = src.get('x-forwarded-proto') || 'http'
  return out
}

function destOpts(target: RouteTarget): { socketPath: string } | { host: string; port: number } {
  // Prefer a live unix socket (second window, other netns). If the file is
  // missing, fall back to 127.0.0.1 so the first window (same netns) still
  // works — official Live once had only a subset of stack-sockets/*.sock.
  if (target.socketPath && existsSync(target.socketPath)) return { socketPath: target.socketPath }
  return { host: '127.0.0.1', port: target.port }
}

function openDestSocket(dest: { socketPath: string } | { host: string; port: number }): net.Socket {
  // Direct connect so NODE_USE_ENV_PROXY / HTTP_PROXY cannot intercept.
  if ('socketPath' in dest) return net.connect({ path: dest.socketPath })
  return net.connect({ host: dest.host, port: dest.port })
}

/**
 * Reverse-proxy to a bundled service over TCP 127.0.0.1 or a shared AF_UNIX
 * socket. Uses node:http.request so we do not go through Bun.fetch — that
 * auto-decompresses gzip but still forwards Content-Encoding: gzip (scripts
 * then fail in the official webview) and honours HTTP_PROXY (official Live
 * may intercept loopback).
 */
export async function proxyHttp(req: Request, target: RouteTarget): Promise<Response> {
  const url = new URL(req.url)
  const path = targetPath(url, target)
  const dest = destOpts(target)
  const host = 'socketPath' in dest ? '127.0.0.1' : `127.0.0.1:${target.port}`
  const headers = headersObject(req.headers, host)
  const body =
    req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.from(await req.arrayBuffer())

  return await new Promise<Response>((resolve) => {
    const opts: http.RequestOptions = {
      ...dest,
      method: req.method,
      path,
      headers,
      agent: false,
      timeout: 15_000,
      createConnection: (_options, callback) => {
        const sock = openDestSocket(dest)
        let done = false
        const finish = (err: Error | null) => {
          if (done) return
          done = true
          callback(err as Error, sock)
        }
        sock.once('error', (err) => finish(err))
        sock.once('connect', () => finish(null))
        return sock
      }
    }
    const up = http.request(opts, (res) => {
      const out = new Headers()
      for (const [key, value] of Object.entries(res.headers)) {
        if (!value || HOP.has(key.toLowerCase())) continue
        for (const item of Array.isArray(value) ? value : [value]) out.append(key, item)
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          res.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
          res.on('end', () => {
            try {
              controller.close()
            } catch {
              // already closed
            }
          })
          res.on('error', (err) => controller.error(err))
        },
        cancel() {
          res.destroy()
        }
      })
      resolve(new Response(stream, { status: res.statusCode ?? 502, statusText: res.statusMessage, headers: out }))
    })
    up.on('error', (err) => {
      resolve(
        new Response(`upstream ${target.name} unavailable: ${err.message}`, {
          status: 502,
          headers: { 'content-type': 'text/plain; charset=utf-8' }
        })
      )
    })
    if (body && body.length) up.write(body)
    up.end()
  })
}

export type WsData = { url: string; headers: Record<string, string>; protocol?: string }

export function isWebSocketRequest(req: Request): boolean {
  const upgrade = req.headers.get('upgrade')
  return !!upgrade && upgrade.toLowerCase() === 'websocket'
}

async function upstreamWsUrl(req: Request, target: RouteTarget): Promise<string> {
  const url = new URL(req.url)
  const path = targetPath(url, target)
  if (target.socketPath && existsSync(target.socketPath)) {
    const port = await localTcpPortForSocket(target.socketPath)
    return `ws://127.0.0.1:${port}${path}`
  }
  return `ws://127.0.0.1:${target.port}${path}`
}

/** Resolves false (never throws) when the upstream cannot be prepared. */
export async function attachWsProxy(server: Server, req: Request, target: RouteTarget): Promise<boolean> {
  const headers: Record<string, string> = {}
  const pass = ['cookie', 'authorization', 'sec-websocket-protocol', 'user-agent', 'origin']
  for (const name of pass) {
    const v = req.headers.get(name)
    if (v) headers[name] = v
  }
  const protocol = req.headers.get('sec-websocket-protocol') || undefined
  let upstream: string
  try {
    upstream = await upstreamWsUrl(req, target)
  } catch (err) {
    console.error('[huly] websocket upstream for', target.name, 'unavailable:', err instanceof Error ? err.message : err)
    return false
  }
  const data: WsData = { url: upstream, headers, protocol }
  return server.upgrade(req, { data })
}

/**
 * Close codes a WebSocket endpoint may send. 1005/1006/1015 are reserved for
 * "no status" / "abnormal" / "TLS" and must never be sent; passing the
 * upstream's 1006 straight to ws.close() threw (swallowed), leaving the page's
 * socket half-open instead of letting Huly reconnect.
 */
export function safeCloseCode(code: number | undefined): number {
  if (typeof code !== 'number' || !Number.isInteger(code)) return 1011
  if (code === 1000 || (code >= 1001 && code <= 1003) || (code >= 1007 && code <= 1014)) return code
  if (code >= 3000 && code <= 4999) return code
  return 1011
}

function safeReason(reason: string | undefined): string {
  const r = String(reason ?? '')
  // Close reason is limited to 123 bytes.
  return Buffer.byteLength(r) <= 123 ? r : Buffer.from(r).subarray(0, 120).toString('utf8')
}

function forceClose(ws: { close: (code?: number, reason?: string) => void; terminate?: () => void }, code: number, reason: string): void {
  try {
    ws.close(safeCloseCode(code), safeReason(reason))
  } catch {
    try {
      ws.terminate?.()
    } catch {
      // ignore
    }
  }
}

type WsBox = {
  data: WsData
  send: (d: string | ArrayBuffer | Uint8Array) => void
  close: (code?: number, reason?: string) => void
  terminate?: () => void
  _peer?: WebSocket
  _closed?: boolean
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
      const peer = new WebSocket(ws.data.url, opts)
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
        if (ws._closed) return
        forceClose(ws, ev.code, ev.reason)
      })
      peer.addEventListener('error', () => {
        if (ws._closed) return
        forceClose(ws, 1011, 'upstream error')
      })
    },
    message(ws: WsBox, message: string | ArrayBuffer | Uint8Array) {
      const peer = ws._peer
      if (!peer || peer.readyState === WebSocket.CONNECTING) {
        ws._buf = ws._buf ?? []
        ws._buf.push(message)
        return
      }
      if (peer.readyState !== WebSocket.OPEN) return
      try {
        peer.send(message)
      } catch {
        forceClose(ws, 1011, 'upstream send failed')
      }
    },
    close(ws: WsBox, code: number, reason: string) {
      ws._closed = true
      ws._buf = []
      try {
        // WebSocket (client API) close() accepts only 1000 or 3000–4999.
        ws._peer?.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, safeReason(reason))
      } catch {
        try {
          ws._peer?.close()
        } catch {
          // ignore
        }
      }
    }
  }
}
