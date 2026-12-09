/**
 * Fix 1: WebSocket proxy to a bundled service behind a shared AF_UNIX socket.
 * Old localTcpPortForSocket spun with Atomics.wait, never saw the shim's
 * "PORT n" stdout event, threw after 5s and crashed the adapter.
 *
 * Usage: bun notes/prove-ws-shim.ts
 */
import { initPaths } from '../src/paths.ts'
import { attachWsProxy, wsHandlers } from '../src/proxy.ts'
import { join } from 'node:path'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

initPaths(join(import.meta.dir, '..'))
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) console.log('ok', name)
  else { failed++; console.error('FAIL', name, detail ?? '') }
}

const dir = mkdtempSync(join(tmpdir(), 'ws-shim-'))
const sock = join(dir, 'transactor.sock')
// "transactor": echo WebSocket server on a unix socket only
const upstream = Bun.serve({
  unix: sock,
  fetch(req, server) { return server.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
  websocket: { message(ws, m) { ws.send(`echo:${m}`) } }
})

const target = { name: 'transactor', port: 0, socketPath: sock, stripPrefix: '/_transactor', websocket: true }
const serverRef: { current: ReturnType<typeof Bun.serve> | null } = { current: null }
const adapter = Bun.serve({
  port: 0,
  async fetch(req) {
    if (await attachWsProxy(serverRef.current!, req, target as never)) return undefined as unknown as Response
    return new Response('websocket upstream unavailable', { status: 502 })
  },
  websocket: wsHandlers() as never
})
serverRef.current = adapter

async function roundTrip(label: string): Promise<void> {
  const t0 = Date.now()
  const got = await new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${adapter.port}/_transactor/x`)
    const timer = setTimeout(() => resolve('timeout'), 8000)
    ws.onopen = () => ws.send(label)
    ws.onmessage = (e) => { clearTimeout(timer); resolve(String(e.data)); ws.close() }
    ws.onerror = () => { clearTimeout(timer); resolve('error') }
  })
  const ms = Date.now() - t0
  check(`${label}: echo through shim (${ms}ms)`, got === `echo:${label}` && ms < 4000, got)
}

await roundTrip('first')   // spawns the python shim
await roundTrip('second')  // reuses the cached shim port
await Promise.all([roundTrip('par-a'), roundTrip('par-b')]) // concurrent: one shim

// missing upstream socket must not crash the adapter
const bad = { ...target, socketPath: join(dir, 'missing.sock') }
const adapter2 = Bun.serve({
  port: 0,
  async fetch(req) {
    if (await attachWsProxy(adapter2, req, bad as never)) return undefined as unknown as Response
    return new Response('websocket upstream unavailable', { status: 502 })
  },
  websocket: wsHandlers() as never
})
const r2 = await new Promise<string>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${adapter2.port}/_transactor/x`)
  ws.onopen = () => resolve('open'); ws.onerror = () => resolve('error'); ws.onclose = () => resolve('closed')
  setTimeout(() => resolve('timeout'), 8000)
})
check('missing socket: adapter survives (no throw)', r2 !== 'timeout', r2)
await roundTrip('after-bad')

upstream.stop(true); adapter.stop(true); adapter2.stop(true)
// The python shims are spawned detached and outlive this process; stop the
// ones that serve sockets in our temp dir.
for (const e of readdirSync('/proc')) {
  if (!/^\d+$/.test(e) || Number(e) === process.pid) continue
  let cmd = ''
  try { cmd = readFileSync(`/proc/${e}/cmdline`, 'utf8') } catch { continue }
  if (cmd.includes('tcp-unix-bridge.py') && cmd.includes(dir)) {
    try { process.kill(Number(e), 'SIGTERM') } catch { /* gone */ }
  }
}
rmSync(dir, { recursive: true, force: true })
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1) }
console.log('PROVE_WS_SHIM_OK')
process.exit(0)
