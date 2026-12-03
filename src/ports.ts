import net from 'node:net'

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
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
