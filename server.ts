import { initPaths } from './src/paths.ts'
import { createFetch, startStack, shutdown, runtime } from './src/app.ts'

initPaths(import.meta.dir)

const serverRef: { current: ReturnType<typeof Bun.serve> | null } = { current: null }
const handlers = createFetch(serverRef)

runtime.ready = startStack().catch((err) => {
  console.error('[huly] failed to start stack', err)
})

const port = Number(process.env.PORT || 3000)
serverRef.current = Bun.serve({
  port,
  hostname: '127.0.0.1',
  fetch: handlers.fetch,
  websocket: handlers.websocket,
  idleTimeout: 255
})

console.log(`[huly] adapter listening on port ${port} (AF_UNIX under acdev)`)

const close = () => {
  shutdown()
  try {
    serverRef.current?.stop(true)
  } catch {
    // ignore
  }
}

process.on('SIGINT', close)
process.on('SIGTERM', close)
