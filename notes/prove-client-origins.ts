/**
 * Fix 2: browser URLs in /config.json must never point at bare
 * http://localhost (acdes maps that to port 80 / 80.sock).
 *
 * Usage: bun notes/prove-client-origins.ts
 */
import { initPaths } from '../src/paths.ts'
import { clientOrigins } from '../src/app.ts'
import { join } from 'node:path'

initPaths(join(import.meta.dir, '..'))
delete process.env.HULY_PUBLIC_ORIGIN
let failed = 0
function expect(name: string, headers: Record<string, string>, http: string) {
  const got = clientOrigins(new Request('http://x/config.json', { headers }))
  const wsWant = http.replace(/^http/, 'ws')
  if (got.http === http && got.ws === wsWant) console.log('ok', name, got.http)
  else { failed++; console.error('FAIL', name, got, 'want', http) }
}
expect('acdes webview Host: localhost', { host: 'localhost' }, 'http://acde.local')
expect('Host: 127.0.0.1', { host: '127.0.0.1' }, 'http://acde.local')
expect('Host: localhost + Referer acde.local', { host: 'localhost', referer: 'http://acde.local/workbench' }, 'http://acde.local')
expect('Host: localhost + loopback Origin', { host: 'localhost', origin: 'http://localhost' }, 'http://acde.local')
expect('Host with port kept', { host: 'localhost:3000' }, 'http://localhost:3000')
expect('Host acde.local kept', { host: 'acde.local' }, 'http://acde.local')
expect('X-Forwarded-Host wins', { host: 'localhost', 'x-forwarded-host': 'huly.example', 'x-forwarded-proto': 'https' }, 'https://huly.example')
process.env.HULY_PUBLIC_ORIGIN = 'http://127.0.0.1:13000'
expect('standalone public origin', { host: 'localhost' }, 'http://127.0.0.1:13000')
if (failed) process.exit(1)
console.log('PROVE_CLIENT_ORIGINS_OK')
