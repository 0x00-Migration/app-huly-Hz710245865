import { spawnSync } from 'node:child_process'

// Ports we must never hand to bundled services (shared machine / site-installed).
const RESERVED = new Set([
  18000, 18081, // ONLYOFFICE on this machine
  9092, 18082, 18083, 33145, 9644, // Redpanda testdeps
  9200, 9300 // Elasticsearch testdeps
])

/**
 * Run a short unhooked Python TCP snippet.
 *
 * Under acdes, the app backend's listen() is rewritten to an AF_UNIX socket
 * (acde-listen.js). Official Live also sets HTTP_PROXY/ALL_PROXY and
 * NODE_USE_ENV_PROXY, and the system proxy refuses loopback. Bun.serve and
 * some runtimes may divert process-local TCP to a path that is not the
 * sandbox netns (inside that netns, the only runtime listener is the
 * 127.0.0.1:3128 forwarder; the backend itself is /run/acde/.../3000.sock).
 *
 * A short-lived python3 process is not hooked, inherits the sandbox netns,
 * and talks to the same 127.0.0.1 that PostgreSQL, MinIO, and `node -r`
 * child services bind. freePort(), waitTcp() and tcpProbe() must all use
 * this path so a port allocated in the sandbox is the one we wait on.
 */
function pythonTcp(code: string, args: string[] = []): ReturnType<typeof spawnSync> {
  return spawnSync('python3', ['-c', code, ...args], { encoding: 'utf8' })
}

function assertHostPort(host: string, port: number): void {
  if (!/^[0-9A-Za-z.:-]+$/.test(host)) {
    throw new Error(`invalid TCP host ${host}`)
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid TCP port ${port}`)
  }
}

/**
 * Pick a free TCP port on 127.0.0.1.
 *
 * Do not call net.Server.listen() here. Under acdev, the app backend's
 * listen() is rewritten to an AF_UNIX socket, so listen(0, '127.0.0.1')
 * comes back as port 0 and every child service would fail to bind.
 */
export function freePort(): Promise<number> {
  for (let i = 0; i < 24; i++) {
    const r = pythonTcp(
      "import socket,sys; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1]); s.close()"
    )
    if (r.status !== 0) {
      return Promise.reject(
        new Error(`port probe failed: ${r.stderr || r.stdout || r.status}`)
      )
    }
    const port = Number((r.stdout || '').trim())
    if (Number.isInteger(port) && port > 0 && !RESERVED.has(port)) {
      return Promise.resolve(port)
    }
  }
  return Promise.reject(new Error('could not allocate a local TCP port'))
}

/** One unhooked connect attempt. Does not use bun/node net.connect. */
export function tcpProbe(host: string, port: number, timeoutSec = 2): { ok: boolean; error: string } {
  assertHostPort(host, port)
  const r = pythonTcp(
    [
      'import socket,sys',
      'host,port,to=sys.argv[1],int(sys.argv[2]),float(sys.argv[3])',
      's=socket.socket(); s.settimeout(to)',
      'try:',
      '    s.connect((host,port)); s.close()',
      'except Exception as e:',
      '    sys.stderr.write(str(e)); sys.exit(1)',
    ].join('\n'),
    [host, String(port), String(timeoutSec)]
  )
  if (r.status === 0) return { ok: true, error: '' }
  const err = (r.stderr || r.stdout || `probe status ${r.status}`).trim()
  return { ok: false, error: err }
}

/** One unhooked connect to an AF_UNIX socket. Shared across netns. */
export function unixProbe(path: string, timeoutSec = 2): { ok: boolean; error: string } {
  if (!path || path.includes('\0') || path.length > 200) {
    throw new Error('invalid unix socket path')
  }
  const r = pythonTcp(
    [
      'import socket,sys,os',
      'path,to=sys.argv[1],float(sys.argv[2])',
      'if not os.path.exists(path):',
      '    sys.stderr.write("no such socket"); sys.exit(1)',
      's=socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(to)',
      'try:',
      '    s.connect(path); s.close()',
      'except Exception as e:',
      '    sys.stderr.write(str(e)); sys.exit(1)',
    ].join('\n'),
    [path, String(timeoutSec)]
  )
  if (r.status === 0) return { ok: true, error: '' }
  const err = (r.stderr || r.stdout || `probe status ${r.status}`).trim()
  return { ok: false, error: err }
}

export type WaitTcpOptions = {
  /** Human-readable service name for errors (e.g. "minio"). */
  label?: string
  /**
   * If this returns an Error, waitTcp stops immediately (child crashed)
   * instead of polling for the rest of the timeout.
   */
  running?: () => Error | null
}

export async function waitTcp(
  host: string,
  port: number,
  timeoutMs = 30_000,
  opts: WaitTcpOptions = {}
): Promise<void> {
  const start = Date.now()
  const label = opts.label || `${host}:${port}`
  let last = ''
  while (Date.now() - start < timeoutMs) {
    const died = opts.running?.()
    if (died) throw died
    const probe = tcpProbe(host, port, 2)
    if (probe.ok) return
    last = probe.error
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(
    `timed out waiting for ${label} at ${host}:${port} after ${timeoutMs}ms: ${last || 'no listener'}`
  )
}
