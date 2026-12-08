/**
 * Serve the exact enter-path HTML the adapter emits (banner injection +
 * rewritten script tags) and check that Chrome requests the webpack
 * bundles and paints Sign Up / Log In.
 *
 * Usage: bun notes/prove-enter-html-scripts.ts
 */
import { prepareFrontHtml, listExternalScriptSrcs } from '../src/front-html.ts'
import { bannerSnippet } from '../src/setup-page.ts'
import http from 'node:http'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { spawn } from 'node:child_process'

const DIST = join(import.meta.dir, '../vendor/services/front/dist')
const OUT = '/tmp/huly-adapter-check'
mkdirSync(OUT, { recursive: true })

const raw = readFileSync(join(DIST, 'index.html'), 'utf8')
const banner = bannerSnippet({
  redpanda: { ok: false, error: 'down', target: '127.0.0.1:9092' },
  elasticsearch: { ok: false, error: 'down', target: 'http://127.0.0.1:9200' }
} as never)
const enterHtml = prepareFrontHtml(raw, banner)
const srcs = listExternalScriptSrcs(enterHtml)

writeFileSync(`${OUT}/enter-path.html`, enterHtml)
const report0 = {
  rawBytes: Buffer.byteLength(raw),
  preparedBytes: Buffer.byteLength(enterHtml),
  rawScriptTags: listExternalScriptSrcs(raw),
  preparedScriptTags: srcs,
  hasDefer: /defer/i.test(enterHtml),
  hasBanner: enterHtml.includes('huly-dopame-banner'),
  scriptsAtEndOfBody: /<script src="\/[^"]+\.js"><\/script>\s*<\/body>/i.test(enterHtml)
}
console.log(JSON.stringify({ html: report0 }, null, 2))

if (report0.rawBytes !== 419) {
  console.error('expected raw index.html to be 419 bytes, got', report0.rawBytes)
}
if (srcs.length < 2) {
  console.error('prepared HTML lost script tags')
  process.exit(1)
}
if (report0.hasDefer) {
  console.error('prepared HTML still has defer; official Live may skip those scripts')
  process.exit(1)
}

const requests: string[] = []
const config = {
  ACCOUNTS_URL: '',
  UPLOAD_URL: '/files',
  FILES_URL: '/files/:workspace/:filename?file=:blobId&workspace=:workspace',
  MODEL_VERSION: '0.7.426',
  VERSION: '0.7.426'
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  requests.push(`${req.method} ${url.pathname}${url.search}`)
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const body = Buffer.from(enterHtml)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': body.length })
    res.end(body)
    return
  }
  if (url.pathname === '/config.json') {
    const host = req.headers.host || '127.0.0.1'
    const body = Buffer.from(JSON.stringify({
      ...config,
      ACCOUNTS_URL: `http://${host}/_accounts`,
      STATS_URL: `http://${host}/_stats`,
      REKONI_URL: `http://${host}/_rekoni`,
      COLLABORATOR_URL: `ws://${host}/_collaborator`
    }))
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(body)
    return
  }
  if (url.pathname === '/_accounts' || url.pathname.startsWith('/_accounts/')) {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
    res.end(JSON.stringify({ error: 'not-configured' }))
    return
  }
  const file = join(DIST, url.pathname)
  if (file.startsWith(DIST) && existsSync(file) && statSync(file).isFile()) {
    const buf = readFileSync(file)
    const e = extname(file).toLowerCase()
    const ct =
      e === '.js' ? 'application/javascript' :
      e === '.css' ? 'text/css' :
      e === '.ico' ? 'image/x-icon' : 'application/octet-stream'
    res.writeHead(200, { 'content-type': ct, 'content-length': buf.length })
    res.end(buf)
    return
  }
  res.writeHead(404)
  res.end('not found')
})

await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
const port = (server.address() as { port: number }).port
const enterUrl = `http://127.0.0.1:${port}/?huly_enter=1`
const shot = `${OUT}/enter-path-signup.png`

const proc = spawn(
  'google-chrome',
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--window-size=1280,800',
    `--screenshot=${shot}`,
    '--virtual-time-budget=20000',
    '--dump-dom',
    '--enable-logging=stderr',
    '--v=0',
    enterUrl
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] }
)
let out = ''
let err = ''
proc.stdout.on('data', (c) => { out += c })
proc.stderr.on('data', (c) => { err += c })
const code: number = await new Promise((resolve) => proc.on('close', resolve))

const requestedJs = srcs.filter((src) => requests.some((l) => l.includes(src)))
const lower = out.toLowerCase()
const hasAppShell =
  lower.includes('form-content') ||
  lower.includes('panel-base') ||
  lower.includes('sign up') ||
  lower.includes('signup') ||
  lower.includes('password') ||
  lower.includes('login')

const report = {
  ...report0,
  enterUrl,
  chromeExit: code,
  requests,
  requestedJs,
  allBundlesRequested: requestedJs.length === srcs.length,
  hasAppShell,
  screenshot: shot,
  htmlLen: out.length,
  bodySnippet: out.replace(/\s+/g, ' ').slice(0, 500),
  chromeLogTail: err.slice(-800)
}
writeFileSync(`${OUT}/prove-enter-html-scripts.json`, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))

server.close()
let failed = false
if (!report.allBundlesRequested) {
  console.error('Chrome did not request all webpack bundles:', srcs, 'got', requestedJs)
  failed = true
}
if (!hasAppShell) {
  console.error('enter-path HTML did not render Sign Up / Log In')
  failed = true
}
if (failed) process.exit(1)
console.log('prove-enter-html-scripts: OK')
