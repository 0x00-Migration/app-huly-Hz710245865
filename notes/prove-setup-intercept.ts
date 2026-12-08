/**
 * Isolation checks for setup-page intercept (Codex archive):
 * - entry (/) still gets setup HTML when bundled not ready / wants setup
 * - chunk / config / account GETs must NOT get setup HTML
 * - when bundled not ready, non-entry GETs return 503 plain text
 *
 * Usage: bun notes/prove-setup-intercept.ts
 */
import { initPaths } from '../src/paths.ts'
import { createFetch, runtime } from '../src/app.ts'
import { setPgPort } from '../src/postgres.ts'
import { join } from 'node:path'
import http from 'node:http'

initPaths(join(import.meta.dir, '..'))

let failed = 0
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) console.log('ok', name)
  else {
    failed++
    console.error('FAIL', name, detail ?? '')
  }
}

function ctype(res: Response): string {
  return (res.headers.get('content-type') || '').toLowerCase()
}

async function bodyText(res: Response): Promise<string> {
  return await res.text()
}

// --- Case A: bundled not ready (ports unset) ---
runtime.ports = {
  account: 0,
  transactor: 0,
  collaborator: 0,
  front: 0,
  fulltext: 0,
  stats: 0,
  rekoni: 0,
  kvs: 0
}
runtime.minio = { api: 0, console: 0 }
setPgPort(0)
runtime.stackReady = false
runtime.stackError = null
runtime.status = {
  redpanda: { ok: false, address: '127.0.0.1:9092', detail: 'down' },
  elasticsearch: { ok: false, address: 'http://127.0.0.1:9200', detail: 'down' }
}
runtime.ready = Promise.resolve()

const serverRef = { current: null as ReturnType<typeof Bun.serve> | null }
const handlers = createFetch(serverRef)
const fetchFn = handlers.fetch.bind(handlers)

{
  const res = await fetchFn(new Request('http://acde.local/'))
  const text = await bodyText(res)
  check('A entry / -> setup html', res.status === 200 && ctype(res).includes('text/html') && text.includes('Redpanda'))
}
{
  const res = await fetchFn(new Request('http://acde.local/index.html'))
  check('A entry /index.html -> setup html', res.status === 200 && ctype(res).includes('text/html'))
}
{
  const res = await fetchFn(new Request('http://acde.local/?huly_enter=1'))
  const text = await bodyText(res)
  check('A enter wait page', res.status === 200 && ctype(res).includes('text/html') && text.includes('href="/__huly/enter"'))
}
for (const path of [
  '/config.json',
  '/assets/index-abc.js',
  '/_accounts/api',
  '/favicon.ico',
  '/dist/main.js'
]) {
  const res = await fetchFn(new Request(`http://acde.local${path}`))
  const text = await bodyText(res)
  check(
    `A non-entry ${path} -> 503 not setup html`,
    res.status === 503 && !ctype(res).includes('text/html') && text.includes('bundled services not ready'),
    { status: res.status, ct: ctype(res), text: text.slice(0, 80) }
  )
}

// --- Case B: bundled ready (TCP probes), external down → only entry gets setup ---
const listeners: http.Server[] = []
async function listen(): Promise<number> {
  const s = http.createServer((_q, r) => {
    r.writeHead(200, { 'content-type': 'application/json' })
    r.end('{"ok":true}')
  })
  listeners.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return (s.address() as { port: number }).port
}

const front = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/config.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ VERSION: '0.7.426', ACCOUNTS_URL: '/_accounts' }))
    return
  }
  if (url.pathname.endsWith('.js')) {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
    res.end('console.log("chunk")')
    return
  }
  if (url.pathname === '/_accounts' || url.pathname.startsWith('/_accounts/')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end('{"account":true}')
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><html><body>front</body></html>')
})
listeners.push(front)
await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
const frontPort = (front.address() as { port: number }).port

const ports = {
  account: await listen(),
  transactor: await listen(),
  collaborator: await listen(),
  front: frontPort,
  fulltext: await listen(),
  stats: await listen(),
  rekoni: await listen(),
  kvs: await listen()
}
const pg = await listen()
const minio = await listen()
runtime.ports = ports
runtime.minio = { api: minio, console: 0 }
setPgPort(pg)
runtime.stackReady = true
runtime.stackError = null
runtime.sockets = {}
runtime.cfg = {
  ...runtime.cfg,
  redpanda: '127.0.0.1:1',
  elasticsearch: 'http://127.0.0.1:1'
}
runtime.status = {
  redpanda: { ok: false, address: '127.0.0.1:1', detail: 'down' },
  elasticsearch: { ok: false, address: 'http://127.0.0.1:1', detail: 'down' }
}

{
  const res = await fetchFn(new Request('http://acde.local/'))
  const text = await bodyText(res)
  check(
    'B entry / -> setup html (external down)',
    res.status === 200 && ctype(res).includes('text/html') && text.includes('Redpanda'),
    { status: res.status, ct: ctype(res), head: text.slice(0, 120) }
  )
}
{
  const res = await fetchFn(new Request('http://acde.local/config.json'))
  const text = await bodyText(res)
  check(
    'B /config.json -> json not setup',
    res.status === 200 && ctype(res).includes('application/json') && !text.includes('Redpanda'),
    { status: res.status, ct: ctype(res), text: text.slice(0, 120) }
  )
}
{
  const res = await fetchFn(new Request('http://acde.local/chunk.js'))
  const text = await bodyText(res)
  check(
    'B /chunk.js -> javascript not setup',
    res.status === 200 &&
      (ctype(res).includes('javascript') || ctype(res).includes('ecmascript')) &&
      text.includes('chunk') &&
      !text.includes('<html'),
    { status: res.status, ct: ctype(res), text: text.slice(0, 80) }
  )
}
{
  // account path is matched by routesFor to account service; here ports.account is a bare listener
  const res = await fetchFn(new Request('http://acde.local/_accounts'))
  const text = await bodyText(res)
  check(
    'B /_accounts -> not setup html',
    res.status === 200 && !ctype(res).includes('text/html') && !text.includes('仍进入应用'),
    { status: res.status, ct: ctype(res), text: text.slice(0, 80) }
  )
}

for (const s of listeners) {
  await new Promise<void>((r) => s.close(() => r()))
}

if (failed) {
  console.error(`prove-setup-intercept: ${failed} failed`)
  process.exit(1)
}
console.log('prove-setup-intercept: all passed')
