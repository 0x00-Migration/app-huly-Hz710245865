import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** Set from server.ts via initPaths(import.meta.dir) so it stays correct after acdev bundles the entry. */
let entryDir = ''

export function initPaths(dir: string): void {
  entryDir = dir
}

export function projectDir(): string {
  if (!entryDir) throw new Error('initPaths(import.meta.dir) must be called from server.ts first')
  return entryDir
}

export const HULY_VERSION = '0.7.426'
export const HULY_TAG = 'v0.7.426'

export function vendorDir(): string {
  return join(projectDir(), 'vendor')
}

export function preloadFile(): string {
  return join(projectDir(), 'src', 'listen-localhost.cjs')
}

export function dataDir(): string {
  return process.env.ACDE_APP_DATA || join(projectDir(), '.dev-data')
}

export function socketsDir(): string {
  const dir = process.env.ACDE_APP_SOCKETS || join(dataDir(), 'sockets')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function publicOrigin(): string {
  return (process.env.HULY_PUBLIC_ORIGIN || 'http://acde.local').replace(/\/$/, '')
}

export function publicWsOrigin(origin = publicOrigin()): string {
  if (origin.startsWith('https://')) return 'wss://' + origin.slice('https://'.length)
  if (origin.startsWith('http://')) return 'ws://' + origin.slice('http://'.length)
  return origin
}
