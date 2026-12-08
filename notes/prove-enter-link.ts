/**
 * Official Live p8: clicking 仍进入应用 did nothing (no 502, no UI change).
 * Likely: 2s innerHTML replace + 30–60s GUI lag drops the click; the control
 * was a JS-only button (no href); document.write may be a no-op in libacde.
 *
 * This test checks:
 *  - setup HTML uses a focusable <a href="/__huly/enter"> in the tab order
 *  - /__huly/enter and /__huly/api/enter-html return prepared HTML
 *  - concurrent status polls + enter requests all finish (no hang)
 *
 * Usage: bun notes/prove-enter-link.ts
 */
import { initPaths } from '../src/paths.ts'
import { setupPageHtml, enterWaitPageHtml, bannerSnippet } from '../src/setup-page.ts'
import { preparedEnterHtml, listExternalScriptSrcs } from '../src/front-html.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppConfig } from '../src/config.ts'
import type { ExternalStatus } from '../src/health.ts'

initPaths(join(import.meta.dir, '..'))
const OUT = '/tmp/huly-adapter-check'
mkdirSync(OUT, { recursive: true })

const cfg: AppConfig = {
  redpanda: '127.0.0.1:9092',
  elasticsearch: 'http://127.0.0.1:9200',
  secret: 'test',
  minioUser: 'huly',
  minioPassword: 'test'
}
const status = {
  redpanda: { ok: false, address: '127.0.0.1:9092', detail: 'down' },
  elasticsearch: { ok: false, address: 'http://127.0.0.1:9200', detail: 'down' }
} as ExternalStatus

let failed = false
const setup = setupPageHtml(cfg, status, { stackReady: true })
writeFileSync(`${OUT}/setup-enter-link.html`, setup)

const open = setup.match(/<a\b[^>]*id="open-app"[^>]*>|<a\b[^>]*href="\/__huly\/enter"[^>]*>/)
const hrefOk = /id="open-app"[^>]*href="\/__huly\/enter"|href="\/__huly\/enter"[^>]*id="open-app"/.test(setup)
const tabindexOk = /id="open-app"[^>]*tabindex="0"|tabindex="0"[^>]*id="open-app"/.test(setup)
const noWrite = !setup.includes('document.write')
const hintOk = setup.includes('acdes open --app huly /__huly/enter')

const focusable: string[] = []
const re = /<(a|button|input|select|textarea)\b([^>]*)>/gi
let m: RegExpExecArray | null
while ((m = re.exec(setup))) {
  const tag = m[1].toLowerCase()
  const attrs = m[2]
  if (/\bdisabled\b/i.test(attrs)) continue
  if (/\btabindex\s*=\s*["']-1["']/i.test(attrs)) continue
  const id = (attrs.match(/\bid=["']([^"']+)["']/) || [])[1] || ''
  const href = (attrs.match(/\bhref=["']([^"']+)["']/) || [])[1] || ''
  focusable.push(`${tag}#${id}${href ? href : ''}`)
}
const enterInTabOrder = focusable.some((x) => x.includes('open-app') && x.includes('/__huly/enter'))
const inputsBeforeEnter =
  focusable.findIndex((x) => x.includes('open-app')) >
  focusable.findIndex((x) => x.includes('redpanda'))

if (!hrefOk || !tabindexOk || !noWrite || !hintOk || !enterInTabOrder || !inputsBeforeEnter) {
  console.error('setup enter link / tab order failed', {
    hrefOk, tabindexOk, noWrite, hintOk, enterInTabOrder, inputsBeforeEnter, focusable, open
  })
  failed = true
}

const wait = enterWaitPageHtml()
if (!wait.includes('href="/__huly/enter"') || wait.includes('document.write')) {
  console.error('wait page still depends on document.write or lacks enter href')
  failed = true
}

const banner = bannerSnippet(status)
function isPrepared(html: string): boolean {
  return (
    listExternalScriptSrcs(html).length >= 2 &&
    !/defer/i.test(html) &&
    html.includes('huly-dopame-banner') &&
    html.includes('<html')
  )
}

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/__huly/api/status') {
      await new Promise((r) => setTimeout(r, 80))
      return Response.json({ stackReady: true, stackError: '', external: status })
    }
    if (url.pathname === '/__huly/api/enter-html') {
      await new Promise((r) => setTimeout(r, 30))
      return new Response(preparedEnterHtml(banner), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
      })
    }
    if (url.pathname === '/__huly/enter' || url.pathname === '/__huly/enter/') {
      await new Promise((r) => setTimeout(r, 30))
      return new Response(preparedEnterHtml(banner), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
      })
    }
    return new Response('no', { status: 404 })
  }
})

const base = `http://127.0.0.1:${server.port}`
const started = Date.now()
const jobs: Promise<Response>[] = []
for (let i = 0; i < 12; i++) jobs.push(fetch(`${base}/__huly/api/status`))
for (let i = 0; i < 6; i++) jobs.push(fetch(`${base}/__huly/api/enter-html`))
for (let i = 0; i < 6; i++) jobs.push(fetch(`${base}/__huly/enter`))
const results = await Promise.all(jobs)
const elapsed = Date.now() - started
const statuses = results.map((r) => r.status)
if (elapsed > 5000 || statuses.some((s) => s !== 200)) {
  console.error('concurrent poll+enter hung or failed', { elapsed, statuses })
  failed = true
}
const enterRes = await fetch(`${base}/__huly/enter`)
const enterHtml = await enterRes.text()
const apiRes = await fetch(`${base}/__huly/api/enter-html`)
const apiHtml = await apiRes.text()
const enterOk = enterRes.ok && isPrepared(enterHtml)
const apiOk = apiRes.ok && isPrepared(apiHtml)
if (!enterOk || !apiOk) {
  console.error('enter documents invalid', {
    enterStatus: enterRes.status, apiStatus: apiRes.status,
    enterBytes: enterHtml.length, apiBytes: apiHtml.length
  })
  failed = true
}

server.stop()

const report = {
  ok: !failed,
  hrefOk,
  tabindexOk,
  noWrite,
  hintOk,
  focusable,
  enterInTabOrder,
  inputsBeforeEnter,
  concurrentMs: elapsed,
  concurrentAll200: statuses.every((s) => s === 200),
  enterBytes: Buffer.byteLength(enterHtml),
  enterOk,
  apiOk
}
writeFileSync(`${OUT}/prove-enter-link.json`, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
if (failed) process.exit(1)
console.log('prove-enter-link: OK')
