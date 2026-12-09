import { spawn } from 'node:child_process'

/**
 * Asynchronous, batched, unhooked connectivity probes.
 *
 * Why python3 and not net.connect: see ports.ts — under acdes the backend's
 * own socket calls can be rewritten / proxied, a short-lived python3 is not.
 *
 * Why async and batched: the previous probes used spawnSync once per target.
 * Every proxied request ran refreshBundledStatus() → 9 × spawnSync(python3),
 * which froze the whole Bun event loop (all HTTP and WebSocket traffic of the
 * window) for hundreds of ms per request, and up to 3 s per status poll when
 * Redpanda was down. One async python process now probes all targets in
 * parallel threads.
 */

export type ProbeTarget =
  | { kind: 'tcp'; host: string; port: number }
  /**
   * AF_UNIX connect. With `eof: true` the probe also waits a moment for the
   * peer to close: tcp-unix-bridge.py accepts first and only then dials the
   * real service, closing the client at once when that service is gone. A
   * bare connect only proved that the python bridge was alive.
   */
  | { kind: 'unix'; path: string; eof?: boolean }
  /** Kafka ApiVersions v0 handshake (a TCP accept alone is not a broker). */
  | { kind: 'kafka'; host: string; port: number }
  /** Plain HTTP/1.0 GET. */
  | { kind: 'http'; host: string; port: number; path: string }

export type ProbeResult = { ok: boolean; error: string; status?: number; body?: string }

const PY = String.raw`
import json, os, socket, struct, sys, threading, time
targets = json.loads(sys.argv[1]); to = float(sys.argv[2]); eof_wait = float(sys.argv[3])
out = [None] * len(targets)

def recvn(s, n):
    buf = b''
    while len(buf) < n:
        d = s.recv(n - len(buf))
        if not d:
            raise Exception('connection closed')
        buf += d
    return buf

def run(i, t):
    try:
        k = t['kind']
        if k == 'unix':
            if not os.path.exists(t['path']):
                raise Exception('no such socket')
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(to)
            s.connect(t['path'])
            if t.get('eof'):
                s.settimeout(eof_wait)
                try:
                    if s.recv(1) == b'':
                        raise Exception('closed at once (service behind the bridge is down)')
                except socket.timeout:
                    pass
            s.close(); out[i] = {'ok': True, 'error': ''}
        elif k == 'tcp':
            s = socket.create_connection((t['host'], int(t['port'])), timeout=to); s.close()
            out[i] = {'ok': True, 'error': ''}
        elif k == 'kafka':
            s = socket.create_connection((t['host'], int(t['port'])), timeout=to); s.settimeout(to)
            cid = b'huly-probe'
            body = struct.pack('>hhih', 18, 0, 0x4855, len(cid)) + cid
            s.sendall(struct.pack('>i', len(body)) + body)
            n = struct.unpack('>i', recvn(s, 4))[0]
            if n < 6 or n > 1 << 20:
                raise Exception('not a Kafka broker (bad frame size %d)' % n)
            data = recvn(s, n); s.close()
            corr, err = struct.unpack('>ih', data[:6])
            if corr != 0x4855:
                raise Exception('not a Kafka broker (bad correlation id)')
            if err != 0:
                raise Exception('Kafka ApiVersions error code %d' % err)
            out[i] = {'ok': True, 'error': ''}
        elif k == 'http':
            s = socket.create_connection((t['host'], int(t['port'])), timeout=to); s.settimeout(to)
            req = 'GET %s HTTP/1.0\r\nHost: %s:%d\r\nAccept: application/json\r\nConnection: close\r\n\r\n' % (t['path'], t['host'], int(t['port']))
            s.sendall(req.encode())
            buf = b''
            while len(buf) < 262144:
                d = s.recv(65536)
                if not d:
                    break
                buf += d
            s.close()
            head, _, body = buf.partition(b'\r\n\r\n')
            line = head.split(b'\r\n', 1)[0].decode('latin-1')
            parts = line.split(' ')
            if len(parts) < 2 or not parts[0].startswith('HTTP/'):
                raise Exception('not an HTTP response: %r' % line[:80])
            out[i] = {'ok': True, 'error': '', 'status': int(parts[1]), 'body': body[:8192].decode('utf-8', 'replace')}
        else:
            raise Exception('unknown probe kind %r' % k)
    except Exception as e:
        out[i] = {'ok': False, 'error': str(e) or e.__class__.__name__}

ths = [threading.Thread(target=run, args=(i, t), daemon=True) for i, t in enumerate(targets)]
for th in ths:
    th.start()
deadline = time.time() + to * 2 + eof_wait + 0.5
for th in ths:
    th.join(max(0.0, deadline - time.time()))
print(json.dumps([o if o is not None else {'ok': False, 'error': 'probe timed out'} for o in out]))
`

const HOST_RE = /^[0-9A-Za-z.:-]+$/

function validTarget(t: ProbeTarget): string | null {
  if (t.kind === 'unix') {
    if (!t.path || t.path.includes('\0') || t.path.length > 200) return 'invalid unix socket path'
    return null
  }
  if (!HOST_RE.test(t.host)) return `invalid host ${t.host}`
  if (!Number.isInteger(t.port) || t.port <= 0 || t.port > 65535) return `invalid port ${t.port}`
  if (t.kind === 'http' && !t.path.startsWith('/')) return 'invalid http path'
  return null
}

/** Probe all targets in one async python3 process. Never rejects. */
export function probeMany(
  targets: ProbeTarget[],
  timeoutSec = 1.5,
  eofWaitSec = 0.3
): Promise<ProbeResult[]> {
  if (targets.length === 0) return Promise.resolve([])
  const results: (ProbeResult | null)[] = targets.map((t) => {
    const bad = validTarget(t)
    return bad ? { ok: false, error: bad } : null
  })
  const live = targets.filter((_, i) => results[i] == null)
  if (live.length === 0) return Promise.resolve(results as ProbeResult[])
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let done = false
    // Declared before finish() can run: a synchronous spawn failure used to
    // hit `timer` in its temporal dead zone and reject this promise.
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (parsed: ProbeResult[] | null, why: string) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      let j = 0
      for (let i = 0; i < results.length; i++) {
        if (results[i] != null) continue
        results[i] = parsed?.[j] ?? { ok: false, error: why }
        j++
      }
      resolve(results as ProbeResult[])
    }
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn('python3', ['-c', PY, JSON.stringify(live), String(timeoutSec), String(eofWaitSec)], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      finish(null, `probe spawn failed: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish(null, 'probe process timed out')
    }, (timeoutSec * 2 + eofWaitSec + 3) * 1000)
    proc.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')))
    proc.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')))
    proc.once('error', (err) => finish(null, `probe spawn failed: ${err.message}`))
    proc.once('close', () => {
      try {
        finish(JSON.parse(stdout.trim().split('\n').pop() || '[]') as ProbeResult[], 'no probe result')
      } catch {
        finish(null, `probe failed: ${(stderr || stdout).trim().slice(-300) || 'no output'}`)
      }
    })
  })
}

export async function probeOne(target: ProbeTarget, timeoutSec = 1.5): Promise<ProbeResult> {
  return (await probeMany([target], timeoutSec))[0]
}

export async function tcpProbeAsync(host: string, port: number, timeoutSec = 1.5): Promise<ProbeResult> {
  return probeOne({ kind: 'tcp', host, port }, timeoutSec)
}
