import net from 'node:net'
import { spawnSync } from 'node:child_process'

// Ports we must never hand to bundled services (shared machine / site-installed).
const RESERVED = new Set([
  18000, 18081, // ONLYOFFICE on this machine
  9092, 18082, 18083, 33145, 9644, // Redpanda testdeps
  9200, 9300 // Elasticsearch testdeps
])

/**
 * Pick a free TCP port on 127.0.0.1.
 *
 * Do not call net.Server.listen() here. Under acdev, the app backend's
 * listen() is rewritten to an AF_UNIX socket, so listen(0, '127.0.0.1')
 * comes back as port 0 and every child service would fail to bind.
 * A short-lived Python process is not hooked, so it can bind 127.0.0.1:0
 * and return a real port.
 */
export function freePort(): Promise<number> {
  for (let i = 0; i < 24; i++) {
    const r = spawnSync(
      'python3',
      [
        '-c',
        "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1]); s.close()"
      ],
      { encoding: 'utf8' }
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

export async function waitTcp(host: string, port: number, timeoutMs = 30_000): Promise<void> {
  const start = Date.now()
  let last = ''
  while (Date.now() - start < timeoutMs) {
    try {
      await new Promise<void>((resolve, reject) => {
        const sock = net.connect({ host, port }, () => {
          sock.end()
          resolve()
        })
        sock.on('error', reject)
        sock.setTimeout(2000, () => {
          sock.destroy()
          reject(new Error('timeout'))
        })
      })
      return
    } catch (err) {
      last = err instanceof Error ? err.message : String(err)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`timed out waiting for ${host}:${port}: ${last}`)
}
