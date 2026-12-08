/**
 * Host test for the official-Live enter HTTP 502.
 *
 * p7 setup did fetch('/?huly_enter=1'), which fell through to proxyHttp.
 * Official Live returned HTTP 502 after a long wait; front.log had no GET.
 * Enter must get prepared HTML from an in-process handler (the same
 * /__huly/api/status family that already works), not via a proxied self-request.
 *
 * Also checks proxyHttp still reaches a unix-socket front when HTTP_PROXY
 * / NODE_USE_ENV_PROXY would otherwise intercept loopback.
 *
 * Usage: bun notes/prove-enter-no-502.ts
 */
import { initPaths } from '../src/paths.ts'
import { preparedEnterHtml, listExternalScriptSrcs, prepareFrontHtml } from '../src/front-html.ts'
import { bannerSnippet } from '../src/setup-page.ts'
import { proxyHttp } from '../src/proxy.ts'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import http from 'node:http'

initPaths(join(import.meta.dir, '..'))

const OUT = '/tmp/huly-adapter-check'
mkdirSync(OUT, { recursive: true })

const banner = bannerSnippet({
  redpanda: { ok: false, error: 'down', target: '127.0.0.1:9092' },
  elasticsearch: { ok: false, error: 'down', target: 'http://127.0.0.1:9200' }
} as never)

let failed = false
const html = preparedEnterHtml(banner)
const srcs = listExternalScriptSrcs(html)
const htmlReport = {
  bytes: Buffer.byteLength(html),
  srcs,
  hasDefer: /defer/i.test(html),
  hasBanner: html.includes('huly-dopame-banner')
}
if (htmlReport.bytes < 1000 || srcs.length < 2 || htmlReport.hasDefer) {
  console.error('preparedEnterHtml is not a usable enter shell', htmlReport)
  failed = true
}

// In-process status?enter=1 — same contract the setup page now uses.
function statusPayload(enter: boolean, ready = true) {
  const payload: Record<string, unknown> = {
    stackReady: ready,
    stackError: '',
    external: { redpanda: { ok: false }, elasticsearch: { ok: false } }
  }
  if (enter && ready) payload.enterHtml = preparedEnterHtml(banner)
  return payload
}

const api = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/__huly/api/status') {
    const body = JSON.stringify(statusPayload(url.searchParams.get('enter') === '1'))
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
    return
  }
  if (url.pathname === '/' && url.searchParams.get('huly_enter') === '1') {
    // Old path: pretend the proxied enter request failed the way Live did.
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('upstream front unavailable: simulated')
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise<void>((r) => api.listen(0, '127.0.0.1', r))
const apiPort = (api.address() as { port: number }).port

const oldRes = await fetch(`http://127.0.0.1:${apiPort}/?huly_enter=1`)
const newRes = await fetch(`http://127.0.0.1:${apiPort}/__huly/api/status?enter=1`)
const newJson = (await newRes.json()) as { stackReady: boolean; enterHtml?: string }
const oldPathWouldFail = oldRes.status === 502
const newPathOk =
  newRes.ok &&
  !!newJson.enterHtml &&
  listExternalScriptSrcs(newJson.enterHtml).length >= 2 &&
  newJson.enterHtml.includes('huly-dopame-banner')

if (!oldPathWouldFail) {
  console.error('expected the old /?huly_enter=1 path to be the 502 case')
  failed = true
}
if (!newPathOk) {
  console.error('status?enter=1 did not return prepared HTML', { status: newRes.status, keys: Object.keys(newJson) })
  failed = true
}

// proxyHttp must not honour HTTP_PROXY (official Live sets it).
const dir = mkdtempSync(join(tmpdir(), 'huly-front-sock-'))
const sockPath = join(dir, 'front.sock')
const frontHits: string[] = []
const frontSrv = http.createServer((req, res) => {
  frontHits.push(`${req.method} ${req.url}`)
  const raw = '<!doctype html><html><head></head><body>front-ok</body></html>'
  const body = prepareFrontHtml(raw, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
})
await new Promise<void>((r) => frontSrv.listen({ path: sockPath }, r))

const evil = http.createServer((_req, res) => {
  res.writeHead(502, { 'content-type': 'text/plain' })
  res.end('evil proxy')
})
await new Promise<void>((r) => evil.listen(0, '127.0.0.1', r))
const evilPort = (evil.address() as { port: number }).port

const prev = {
  HTTP_PROXY: process.env.HTTP_PROXY,
  http_proxy: process.env.http_proxy,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  ALL_PROXY: process.env.ALL_PROXY,
  NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
  NO_PROXY: process.env.NO_PROXY,
  no_proxy: process.env.no_proxy
}
process.env.HTTP_PROXY = `http://127.0.0.1:${evilPort}`
process.env.http_proxy = process.env.HTTP_PROXY
process.env.HTTPS_PROXY = process.env.HTTP_PROXY
process.env.ALL_PROXY = process.env.HTTP_PROXY
process.env.NODE_USE_ENV_PROXY = '1'
delete process.env.NO_PROXY
delete process.env.no_proxy

const proxied = await proxyHttp(new Request('http://acde.local/?huly_enter=1'), {
  name: 'front',
  port: 1,
  socketPath: sockPath
})
const proxiedBody = await proxied.text()
const proxyOk = proxied.ok && frontHits.length > 0 && !proxiedBody.includes('evil proxy')

if (!proxyOk) {
  console.error('proxyHttp hit the env proxy or missed the unix socket', {
    status: proxied.status,
    body: proxiedBody.slice(0, 200),
    frontHits
  })
  failed = true
}

for (const [k, v] of Object.entries(prev)) {
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
}

const report = {
  ok: !failed,
  html: htmlReport,
  oldPathStatus: oldRes.status,
  newPathOk,
  enterHtmlBytes: newJson.enterHtml ? Buffer.byteLength(newJson.enterHtml) : 0,
  proxyHttpViaUnixDespiteHttpProxy: {
    status: proxied.status,
    frontHits,
    ok: proxyOk
  }
}
writeFileSync(`${OUT}/prove-enter-no-502.json`, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))

api.close()
frontSrv.close()
evil.close()
try { rmSync(dir, { recursive: true }) } catch { /* ignore */ }

if (failed) process.exit(1)
console.log('prove-enter-no-502: OK')
