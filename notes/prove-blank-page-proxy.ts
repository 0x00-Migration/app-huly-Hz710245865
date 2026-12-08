/**
 * Host reproduction of the official-Live blank webview, and a check that
 * the fixed proxy lets the first-run page render.
 *
 * Old bug: Bun.fetch decompresses gzip JS but forwards Content-Encoding:
 * gzip. Official webviews fail with a blank white page (banner still
 * injects, because HTML was rewritten and had encoding stripped).
 *
 * Usage: bun notes/prove-blank-page-proxy.ts
 */
import { proxyHttp } from '../src/proxy.ts'
import http from 'node:http'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { spawn } from 'node:child_process'

const DIST = join(import.meta.dir, '../vendor/services/front/dist')
const OUT = '/tmp/huly-adapter-check'
const GOOD_PORT = 19165
const BAD_PORT = 19166

function ctype(file: string): string {
  const e = extname(file).toLowerCase()
  if (e === '.js') return 'application/javascript'
  if (e === '.css') return 'text/css'
  if (e === '.html') return 'text/html; charset=utf-8'
  if (e === '.json') return 'application/json'
  if (e === '.ico') return 'image/x-icon'
  if (e === '.svg') return 'image/svg+xml'
  if (e === '.woff2') return 'font/woff2'
  if (e === '.png') return 'image/png'
  return 'application/octet-stream'
}

const config = {
  ACCOUNTS_URL: 'http://127.0.0.1:' + GOOD_PORT + '/_accounts',
  UPLOAD_URL: '/files',
  FILES_URL: '/files/:workspace/:filename?file=:blobId&workspace=:workspace',
  REKONI_URL: 'http://127.0.0.1:' + GOOD_PORT + '/_rekoni',
  COLLABORATOR_URL: 'ws://127.0.0.1:' + GOOD_PORT + '/_collaborator',
  STATS_URL: 'http://127.0.0.1:' + GOOD_PORT + '/_stats',
  TELEGRAM_URL: '',
  GMAIL_URL: '',
  CALENDAR_URL: '',
  DISABLE_SIGNUP: '',
  HIDE_LOCAL_LOGIN: '',
  MODEL_VERSION: '0.7.426',
  VERSION: '0.7.426'
}

function serveDist(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/config.json') {
    const body = Buffer.from(JSON.stringify(config))
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' })
    res.end(body)
    return
  }
  let path = url.pathname === '/' ? '/index.html' : url.pathname
  const file = join(DIST, path)
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) {
    // SPA fallback
    const index = readFileSync(join(DIST, 'index.html'))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': index.length })
    res.end(index)
    return
  }
  const wantGzip = (req.headers['accept-encoding'] || '').includes('gzip')
  const gz = file + '.gz'
  if (wantGzip && existsSync(gz) && extname(file) === '.js') {
    const buf = readFileSync(gz)
    res.writeHead(200, {
      'content-type': ctype(file),
      'content-encoding': 'gzip',
      'content-length': buf.length
    })
    res.end(buf)
    return
  }
  const buf = readFileSync(file)
  if (wantGzip && extname(file) === '.js') {
    const z = gzipSync(buf)
    res.writeHead(200, { 'content-type': ctype(file), 'content-encoding': 'gzip', 'content-length': z.length })
    res.end(z)
    return
  }
  res.writeHead(200, { 'content-type': ctype(file), 'content-length': buf.length })
  res.end(buf)
}

const upstream = http.createServer(serveDist)
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = (upstream.address() as { port: number }).port
const target = { name: 'front' as const, port: upPort }

function brokenFetchProxy(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = `http://127.0.0.1:${upPort}${req.url || '/'}`
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') headers[k] = v
  }
  fetch(url, { headers }).then(async (up) => {
    const buf = Buffer.from(await up.arrayBuffer())
    res.statusCode = up.status
    up.headers.forEach((value, key) => {
      if (key === 'transfer-encoding') return
      res.setHeader(key, value)
    })
    res.end(buf)
  }).catch((err) => {
    res.statusCode = 502
    res.end(String(err))
  })
}

async function goodProxy(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const host = req.headers.host || '127.0.0.1'
  const request = new Request(`http://${host}${req.url || '/'}`, {
    method: req.method,
    headers: req.headers as HeadersInit
  })
  const path = new URL(request.url).pathname
  if (path === '/_accounts' || path.startsWith('/_accounts/')) {
    // Minimal account stub so the SPA can draw the login/signup panel.
    const body = JSON.stringify({ error: 'not-configured', message: 'ok-for-render' })
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
    res.end(body)
    return
  }
  const proxied = await proxyHttp(request, target)
  const headers: Record<string, string | string[]> = {}
  proxied.headers.forEach((value, key) => {
    if (key === 'transfer-encoding' || key === 'connection') return
    headers[key] = value
  })
  if (path === '/config.json') {
    const raw = Buffer.from(await proxied.arrayBuffer())
    const json = JSON.parse(raw.toString('utf8'))
    json.ACCOUNTS_URL = `http://${host}/_accounts`
    json.COLLABORATOR_URL = `ws://${host}/_collaborator`
    json.STATS_URL = `http://${host}/_stats`
    json.REKONI_URL = `http://${host}/_rekoni`
    const out = Buffer.from(JSON.stringify(json))
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': out.length })
    res.end(out)
    return
  }
  res.writeHead(proxied.status, headers)
  if (proxied.body) {
    const buf = Buffer.from(await proxied.arrayBuffer())
    res.end(buf)
  } else {
    res.end()
  }
}

const good = http.createServer((req, res) => { void goodProxy(req, res) })
const bad = http.createServer(brokenFetchProxy)
await new Promise<void>((r) => good.listen(GOOD_PORT, '127.0.0.1', r))
await new Promise<void>((r) => bad.listen(BAD_PORT, '127.0.0.1', r))

async function chromeDump(url: string, screenshot: string): Promise<{ html: string; log: string }> {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--window-size=1280,800',
    `--screenshot=${screenshot}`,
    '--virtual-time-budget=20000',
    '--dump-dom',
    url
  ]
  const proc = spawn('google-chrome', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  proc.stdout.on('data', (c) => { out += c })
  proc.stderr.on('data', (c) => { err += c })
  const code: number = await new Promise((resolve) => proc.on('close', resolve))
  return { html: out, log: err + `\nexit=${code}` }
}

function pageHasAppShell(html: string): boolean {
  const lower = html.toLowerCase()
  // After JS runs, Huly's login/signup mounts into the empty body.
  return (
    lower.includes('form-content') ||
    lower.includes('panel-base') ||
    lower.includes('sign up') ||
    lower.includes('signup') ||
    lower.includes('create workspace') ||
    lower.includes('password') ||
    lower.includes('type="password"') ||
    lower.includes('login')
  )
}

function decodingFailed(log: string): boolean {
  return /ERR_CONTENT_DECODING_FAILED|Failed to decode|net::ERR_CONTENT_DECODING/.test(log)
}

const badShot = `${OUT}/blank-repro-bad-proxy.png`
const goodShot = `${OUT}/signup-good-proxy.png`
const badRun = await chromeDump(`http://127.0.0.1:${BAD_PORT}/`, badShot)
const goodRun = await chromeDump(`http://127.0.0.1:${GOOD_PORT}/`, goodShot)

const report = {
  upstream: upPort,
  badProxy: BAD_PORT,
  goodProxy: GOOD_PORT,
  bad: {
    screenshot: badShot,
    decodingFailed: decodingFailed(badRun.log),
    hasAppShell: pageHasAppShell(badRun.html),
    htmlLen: badRun.html.length,
    bodySnippet: badRun.html.replace(/\s+/g, ' ').slice(0, 400)
  },
  good: {
    screenshot: goodShot,
    decodingFailed: decodingFailed(goodRun.log),
    hasAppShell: pageHasAppShell(goodRun.html),
    htmlLen: goodRun.html.length,
    bodySnippet: goodRun.html.replace(/\s+/g, ' ').slice(0, 800)
  }
}
await Bun.write(`${OUT}/prove-blank-page-report.json`, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))

let failed = false
if (!report.bad.decodingFailed && report.bad.hasAppShell) {
  console.error('expected the old Bun.fetch proxy to break gzip JS')
  failed = true
}
if (report.good.decodingFailed) {
  console.error('fixed proxy still has content-decoding errors')
  failed = true
}
if (!report.good.hasAppShell) {
  console.error('fixed proxy did not render a login/signup shell')
  failed = true
}

good.close()
bad.close()
upstream.close()
if (failed) process.exit(1)
console.log('prove-blank-page-proxy: OK')
