/**
 * Checks for the review fixes (async probes, Kafka/ES health, config
 * validation and recovery, lease lock and heartbeats, WebSocket close codes,
 * fulltext/status caching). Runs without vendor/ and without acdes.
 * Linux-only parts (AF_UNIX bridge EOF check) are skipped elsewhere.
 *
 * Usage: bun notes/prove-review-fixes.ts
 */
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import net from 'node:net'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { initPaths } from '../src/paths.ts'

initPaths(join(import.meta.dir, '..'))
const data = mkdtempSync(join(tmpdir(), 'huly-review-'))
process.env.ACDE_APP_DATA = data
process.env.ACDE_APP_SOCKETS = join(data, 'sockets')

const { probeMany } = await import('../src/probe.ts')
const { checkRedpanda, checkElasticsearch } = await import('../src/health.ts')
const { parseRedpanda, loadConfig, saveConfig, configPath } = await import('../src/config.ts')
const { safeCloseCode } = await import('../src/proxy.ts')
const lock = await import('../src/stack-lock.ts')
const { SELF_ID, SELF_NS, peerAlive, PEER_TTL_MS } = await import('../src/identity.ts')
const app = await import('../src/app.ts')

let failed = 0
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) console.log('ok', name)
  else {
    failed++
    console.error('FAIL', name, detail ?? '')
  }
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return (server.address() as net.AddressInfo).port
}

const servers: net.Server[] = []

// --- 1. probes are async: the event loop keeps running while they run ------
{
  let ticks = 0
  const t = setInterval(() => ticks++, 10)
  const started = Date.now()
  const res = await probeMany([{ kind: 'tcp', host: '127.0.0.1', port: 1 }], 1)
  clearInterval(t)
  check('probe of a closed port fails', !res[0].ok, res[0])
  check('event loop ran during probe', ticks >= Math.floor((Date.now() - started) / 40), { ticks, ms: Date.now() - started })
}

// --- 2. Kafka handshake: a bare TCP accept is no longer "connected" ---------
{
  const fakeBroker = net.createServer((sock) => {
    let buf = Buffer.alloc(0)
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c])
      if (buf.length < 4) return
      const size = buf.readInt32BE(0)
      if (buf.length < 4 + size) return
      const corr = buf.readInt32BE(8)
      const body = Buffer.alloc(4 + 2 + 4)
      body.writeInt32BE(corr, 0)
      body.writeInt16BE(0, 4)
      body.writeInt32BE(0, 6)
      const frame = Buffer.alloc(4)
      frame.writeInt32BE(body.length, 0)
      sock.end(Buffer.concat([frame, body]))
    })
  })
  const acceptAndClose = net.createServer((sock) => sock.destroy())
  servers.push(fakeBroker, acceptAndClose)
  const kp = await listen(fakeBroker)
  const dp = await listen(acceptAndClose)
  const good = await checkRedpanda(`127.0.0.1:${kp}`)
  check('Kafka ApiVersions answered -> connected', good.ok, good)
  const bad = await checkRedpanda(`127.0.0.1:${dp}`)
  check('TCP accept without Kafka -> not connected', !bad.ok, bad)
  const invalid = await checkRedpanda('http://x:9092')
  check('invalid Redpanda address -> not connected, no throw', !invalid.ok, invalid)
}

// --- 3. Elasticsearch over the unhooked probe ------------------------------
{
  let health = 'yellow'
  const es = http.createServer((req, res) => {
    if (req.url === '/_cluster/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: health }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  servers.push(es)
  const port = await listen(es)
  const ok = await checkElasticsearch(`http://127.0.0.1:${port}`)
  check('ES yellow -> connected', ok.ok, ok)
  health = 'red'
  const red = await checkElasticsearch(`http://127.0.0.1:${port}/`)
  check('ES red -> not connected', !red.ok, red)
  const invalid = await checkElasticsearch('127.0.0.1:9200')
  check('ES URL without scheme -> not connected, no throw', !invalid.ok, invalid)
}

// --- 4. Redpanda address validation ---------------------------------------
{
  const valid = ['127.0.0.1:9092', 'localhost', 'kafka://redpanda.local:19092', '[::1]:9092']
  for (const v of valid) {
    let ok = true
    try {
      parseRedpanda(v)
    } catch {
      ok = false
    }
    check(`parseRedpanda accepts ${v}`, ok)
  }
  for (const v of ['', 'http://x:9092', '127.0.0.1 :9092', 'a:b:c', '127.0.0.1:99999', '127.0.0.1:x']) {
    let threw = false
    try {
      parseRedpanda(v)
    } catch {
      threw = true
    }
    check(`parseRedpanda rejects ${JSON.stringify(v)}`, threw)
  }
}

// --- 5. config: invalid input is rejected before saving; torn file recovered -
{
  const cfg = loadConfig()
  app.runtime.cfg = cfg
  const before = readFileSync(configPath(), 'utf8')
  let rejected = false
  try {
    await app.updateExternalConfig({ redpanda: 'http://bad:9092' })
  } catch {
    rejected = true
  }
  check('updateExternalConfig rejects invalid Redpanda', rejected)
  check('config.json unchanged after rejected update', readFileSync(configPath(), 'utf8') === before)

  saveConfig({ ...cfg, redpanda: '127.0.0.1:1' }) // creates .bak of the previous good file
  writeFileSync(configPath(), '{"redpanda": "127.0.0.1:1", "secr') // torn write
  const restored = loadConfig()
  check('torn config.json restored from .bak (same secret)', restored.secret === cfg.secret, restored)
  check('MinIO password kept', restored.minioPassword === cfg.minioPassword)

  rmSync(configPath() + '.bak', { force: true })
  writeFileSync(configPath(), '{oops')
  let threw = false
  try {
    loadConfig()
  } catch {
    threw = true
  }
  check('broken config.json without backup is reported, not regenerated', threw)
  saveConfig(cfg)
}

// --- 6. WebSocket close codes ---------------------------------------------
{
  check('1006 -> 1011', safeCloseCode(1006) === 1011)
  check('1005 -> 1011', safeCloseCode(1005) === 1011)
  check('1000 kept', safeCloseCode(1000) === 1000)
  check('4001 kept', safeCloseCode(4001) === 4001)
  check('undefined -> 1011', safeCloseCode(undefined) === 1011)
}

// --- 7. lease lock --------------------------------------------------------
{
  mkdirSync(data, { recursive: true })
  const order: string[] = []
  await Promise.all([
    lock.withStackLock(async () => {
      order.push('a1')
      await new Promise((r) => setTimeout(r, 100))
      order.push('a2')
    }),
    lock.withStackLock(async () => {
      order.push('b1')
      order.push('b2')
    })
  ])
  check('in-process callers serialised', order.join(',') === 'a1,a2,b1,b2', order)

  // A fresh lock held by an adapter in another PID namespace is respected...
  mkdirSync(lock.lockDirPath())
  writeFileSync(join(lock.lockDirPath(), 'holder.json'), JSON.stringify({ id: 'other', pid: 999999, ns: 'pid:[other]', ts: Date.now() }))
  const busy = await lock.withStackLock(() => 1, 600)
  check('fresh foreign lock is not broken (pid looks dead only because of the namespace)', !busy.ok)
  // ...but an expired lease is broken.
  writeFileSync(join(lock.lockDirPath(), 'holder.json'), JSON.stringify({ id: 'other', pid: 999999, ns: 'pid:[other]', ts: Date.now() - 60_000 }))
  const got = await lock.withStackLock(() => 2, 2_000)
  check('expired foreign lease is broken', got.ok && got.value === 2, got)
  check('lock released afterwards', !existsSync(lock.lockDirPath()))
}

// --- 8. heartbeats instead of pids ----------------------------------------
{
  const now = Date.now()
  check('foreign peer with fresh heartbeat is alive', peerAlive({ pid: 999999, ns: 'pid:[other]', seen: now }))
  check('foreign peer with old heartbeat is gone', !peerAlive({ pid: 1, ns: 'pid:[other]', seen: now - PEER_TTL_MS - 1 }))
  if (SELF_NS) {
    check('same-namespace peer with dead pid is gone at once', !peerAlive({ pid: 999999, ns: SELF_NS, seen: now }))
  }
  const base = {
    version: 1 as const,
    status: 'ready' as const,
    ownerPid: 20,
    members: [20, 20],
    ports: { account: 1, transactor: 1, collaborator: 1, front: 1, fulltext: 1, stats: 1, rekoni: 1, kvs: 1 },
    minio: { api: 1, console: 1 },
    postgres: 1,
    fulltextStarted: false,
    servicePids: {},
    startedAt: new Date().toISOString()
  }
  // Two windows, both "pid 20" in their own namespaces (seen on official Live).
  const st = lock.pruneMembers({
    ...base,
    ownerId: 'w1',
    peers: {
      w1: { pid: 20, ns: 'pid:[1]', seen: now },
      w2: { pid: 20, ns: 'pid:[2]', seen: now },
      gone: { pid: 20, ns: 'pid:[3]', seen: now - 120_000 }
    }
  })
  check('owner alive by heartbeat although its pid is not ours', lock.ownerAlive(st))
  check('expired peer pruned', !('gone' in (st.peers ?? {})) && Object.keys(st.peers ?? {}).length === 2, st.peers)
  const dead = lock.pruneMembers({ ...base, ownerId: 'w1', peers: { w1: { pid: 20, ns: 'pid:[1]', seen: now - 120_000 } } })
  check('owner with stale heartbeat is dead', !lock.ownerAlive(dead) && dead.ownerId === undefined)
  check('legacy state without heartbeat: foreign pid not trusted', !lock.ownerAlive({ ...base, ownerPid: process.pid, pidNs: 'pid:[x]' }))
  void SELF_ID
}

// --- 9. status probes cached and shared between concurrent requests --------
{
  const listeners: http.Server[] = []
  const mk = async () => {
    const s = http.createServer((_q, r) => r.end('ok'))
    listeners.push(s)
    servers.push(s)
    return listen(s)
  }
  app.runtime.ports = {
    account: await mk(),
    transactor: await mk(),
    collaborator: await mk(),
    front: await mk(),
    fulltext: 0,
    stats: await mk(),
    rekoni: await mk(),
    kvs: await mk()
  }
  const { setPgPort } = await import('../src/postgres.ts')
  setPgPort(await mk())
  app.runtime.minio = { api: await mk(), console: 0 }
  app.runtime.sockets = {}
  app.runtime.stackRole = 'member'
  const t0 = Date.now()
  const all = await Promise.all(Array.from({ length: 20 }, () => app.refreshBundledStatus()))
  const first = Date.now() - t0
  const t1 = Date.now()
  await app.refreshBundledStatus()
  const cached = Date.now() - t1
  check('20 concurrent status checks all ready', all.every((b) => b.ready), all[0])
  check('cached status check is immediate', cached < 50, { first, cached })
  app.runtime.stackRole = 'none'
}

// --- 10. AF_UNIX bridge: a live bridge in front of a dead service is "down" --
if (process.platform === 'linux') {
  const script = join(import.meta.dir, '..', 'scripts', 'tcp-unix-bridge.py')
  const sockDead = join(data, 'dead.sock')
  const sockLive = join(data, 'live.sock')
  const live = http.createServer((_q, r) => r.end('ok'))
  servers.push(live)
  const livePort = await listen(live)
  const p1 = spawn('python3', [script, 'unix', sockDead, '127.0.0.1', '1'], { stdio: 'ignore' })
  const p2 = spawn('python3', [script, 'unix', sockLive, '127.0.0.1', String(livePort)], { stdio: 'ignore' })
  for (let i = 0; i < 50 && !(existsSync(sockDead) && existsSync(sockLive)); i++) await new Promise((r) => setTimeout(r, 100))
  const [d, l] = await probeMany([
    { kind: 'unix', path: sockDead, eof: true },
    { kind: 'unix', path: sockLive, eof: true }
  ])
  check('bridge to a dead service is reported down', !d.ok, d)
  check('bridge to a live service is reported up', l.ok, l)
  p1.kill()
  p2.kill()
} else {
  console.log('skip AF_UNIX bridge checks on', process.platform)
}

// --- 11. backend.localPorts: site-installed services reachable from the sandbox
{
  const raw = readFileSync(join(import.meta.dir, '..', 'acde.config.jsonc'), 'utf8')
  const cfg = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as { backend?: { port?: number; localPorts?: number[] } }
  const lp = cfg.backend?.localPorts ?? []
  check('localPorts declares Redpanda 9092 and Elasticsearch 9200', lp.includes(9092) && lp.includes(9200), lp)
  const own = cfg.backend?.port ?? 3000
  const bad = lp.filter(
    (p) => !Number.isInteger(p) || p < 1024 || p > 65535 || [3128, 3129, 5252, own].includes(p) || (p >= 32768 && p <= 60999)
  )
  check('localPorts follow the platform rules (<=8, unique, allowed range)', lp.length <= 8 && new Set(lp).size === lp.length && bad.length === 0, { lp, bad })
  const { freePort } = await import('../src/ports.ts')
  const picked = new Set<number>()
  for (let i = 0; i < 20; i++) picked.add(await freePort())
  check('bundled services never get a localPorts port', lp.every((p) => !picked.has(p)))
}

// --- 12. fulltext / queue services only from the window that hosts the stack
// Regression for CES 2026-12-09: an adapter in another window became owner,
// started a second fulltext in its own network namespace (127.0.0.1 account
// and stats unreachable: "Workspace not available for token"), and that
// fulltext acknowledged and dropped the tx of a new issue (MIGRA-2).
{
  const { SELF_NETNS } = await import('../src/identity.ts')
  const { systemToken, SYSTEM_ACCOUNT_UUID } = await import('../src/fulltext-reindex.ts')
  const { createHmac } = await import('node:crypto')

  // fake Kafka (ApiVersions ok) and ES (green) so both on-site checks pass
  const broker = net.createServer((sock) => {
    let buf = Buffer.alloc(0)
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c])
      if (buf.length < 4 || buf.length < 4 + buf.readInt32BE(0)) return
      const body = Buffer.alloc(10)
      body.writeInt32BE(buf.readInt32BE(8), 0)
      const frame = Buffer.alloc(4)
      frame.writeInt32BE(body.length, 0)
      sock.end(Buffer.concat([frame, body]))
    })
  })
  const es = http.createServer((_q, r) => {
    r.writeHead(200, { 'content-type': 'application/json' })
    r.end('{"status":"green"}')
  })
  servers.push(broker, es)
  const kp = await listen(broker)
  const ep = await listen(es)
  app.runtime.cfg = { ...app.runtime.cfg, redpanda: `127.0.0.1:${kp}`, elasticsearch: `http://127.0.0.1:${ep}` }

  const attempts: string[] = []
  const origError = console.error
  const origWarn = console.warn
  const capture = (...a: unknown[]) => attempts.push(a.map(String).join(' '))
  const tryStart = async () => {
    attempts.length = 0
    console.error = capture
    console.warn = capture
    try {
      await app.refreshExternal()
      await new Promise((r) => setTimeout(r, 300))
    } finally {
      console.error = origError
      console.warn = origWarn
    }
    return attempts.some((l) => l.includes('fulltext failed to start'))
  }

  app.runtime.stackRole = 'owner'
  app.runtime.stackReady = true
  app.runtime.fulltextStarted = false
  app.runtime.queue = { broker: app.runtime.cfg.redpanda, ok: true }

  app.runtime.stackNetNs = 'net:[another-window]'
  check('owner in another window does not host the stack', !app.hostsStack())
  check('owner in another window never starts fulltext', !(await tryStart()), attempts)

  app.runtime.stackNetNs = null
  check('legacy state: adapter without its own PostgreSQL does not host the stack', !app.hostsStack())
  check('legacy state: no fulltext start without own PostgreSQL', !(await tryStart()), attempts)

  app.runtime.queue = { broker: 'old:9092', ok: false }
  app.runtime.stackNetNs = 'net:[another-window]'
  await tryStart()
  await new Promise((r) => setTimeout(r, 200))
  check(
    'owner in another window does not restart queue services, says why',
    !!app.runtime.queue?.stale && !attempts.some((l) => l.includes('restarting queue services')),
    app.runtime.queue
  )

  if (SELF_NETNS) {
    app.runtime.stackNetNs = SELF_NETNS
    app.runtime.queue = { broker: app.runtime.cfg.redpanda, ok: true }
    check('adapter in the stack namespace hosts the stack', app.hostsStack())
    // vendor/ is absent here, so the start attempt itself fails - that it is attempted is the point
    check('adapter in the stack namespace does start fulltext', await tryStart(), attempts)

    // A fulltext from an earlier adapter of this sandbox is running, but the
    // TCP probe fails (CES 23:37: task limit): must not start a second one.
    const { serviceNeedle } = await import('../src/stale-stack.ts')
    const { spawn } = await import('node:child_process')
    const fake = spawn('python3', ['-c', 'import time; time.sleep(30)', serviceNeedle('fulltext')], { stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 300))
    app.runtime.ports = { ...app.runtime.ports, fulltext: 1 }
    app.runtime.fulltextStarted = true
    app.runtime.fulltextWith = { redpanda: app.runtime.cfg.redpanda, elasticsearch: app.runtime.cfg.elasticsearch }
    const started = await tryStart()
    check('running fulltext found by process; no duplicate when the probe fails', !started && app.runtime.fulltextStarted, attempts)
    fake.kill()
  } else {
    console.log('skip same-namespace fulltext start check (no /proc on', process.platform + ')')
  }
  app.runtime.stackRole = 'none'
  app.runtime.stackReady = false

  // system token for PUT /api/v1/reindex: same claims/algorithm as server-token generateToken
  const ws = '0b6ff0c8-6d1c-4e8b-9a0f-3d8a2a1f6e11'
  const tok = systemToken('s3cret', ws)
  const [h, p, s] = tok.split('.')
  const dec = (x: string) => JSON.parse(Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  const expect = createHmac('sha256', 's3cret').update(`${h}.${p}`).digest('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
  check('reindex token: HS256 header', dec(h).alg === 'HS256' && dec(h).typ === 'JWT', dec(h))
  check(
    'reindex token: system account, workspace, service fulltext',
    dec(p).account === SYSTEM_ACCOUNT_UUID && dec(p).workspace === ws && dec(p).extra?.service === 'fulltext',
    dec(p)
  )
  check('reindex token: signature', s === expect)
}

for (const s of servers) s.close()
rmSync(data, { recursive: true, force: true })
if (failed) {
  console.error(`prove-review-fixes: ${failed} failed`)
  process.exit(1)
}
console.log('PROVE_REVIEW_FIXES_OK')
process.exit(0)
