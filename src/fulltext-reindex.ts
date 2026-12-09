import { createHmac } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import type { AppConfig } from './config.ts'
import { dataDir } from './paths.ts'
import { pgPort, postgresBin, postgresLibEnv, PG_DATABASE, PG_USER } from './postgres.ts'

/**
 * One-time full reindex of every workspace after the fulltext fix.
 *
 * Huly's fulltext acknowledges a tx message even when it cannot build the
 * workspace indexer (createIndexer → "Workspace not available for token" →
 * withIndexer returns false → processTransactions returns normally). Earlier
 * builds could start a second fulltext in another window's sandbox, where
 * account/stats on 127.0.0.1 do not exist; it took the tx partition and
 * dropped new issues for good (e.g. MIGRA-2 stayed out of Elasticsearch after
 * every restart). A full reindex rebuilds the index from the database.
 *
 * Uses fulltext's own API (PUT /api/v1/reindex) with a system-account token,
 * the same token fulltext itself generates (jwt-simple, HS256, SERVER_SECRET).
 * Runs once per data directory; a marker file records success.
 */

/** Huly core `systemAccountUuid` (v0.7.426). */
export const SYSTEM_ACCOUNT_UUID = '1749089e-22e6-48de-af4e-165e18fbd2f9'
export const REINDEX_MARKER = 'fulltext-reindex-v1.done'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
}

/** Token equal in content to server-token generateToken(systemAccountUuid, ws, { service: 'fulltext' }). */
export function systemToken(secret: string, workspace: string): string {
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'HS256' }))
  const payload = b64url(JSON.stringify({ extra: { service: 'fulltext' }, account: SYSTEM_ACCOUNT_UUID, workspace }))
  const sig = b64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest())
  return `${header}.${payload}.${sig}`
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = ''
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      resolve({ code: null, out: String(err) })
      return
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // ignore
      }
    }, timeoutMs)
    proc.stdout?.on('data', (c: Buffer) => (out += c.toString('utf8')))
    proc.stderr?.on('data', (c: Buffer) => (out += c.toString('utf8')))
    proc.once('error', (err) => {
      clearTimeout(timer)
      resolve({ code: null, out: out + String(err) })
    })
    proc.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out })
    })
  })
}

/** Workspace uuids from the account database (global_account.workspace). */
export async function listWorkspaces(): Promise<string[]> {
  const r = await run(
    postgresBin('psql'),
    ['-h', '127.0.0.1', '-p', String(pgPort()), '-U', PG_USER, '-d', PG_DATABASE, '-Atc', 'SELECT uuid FROM global_account.workspace'],
    postgresLibEnv(),
    15_000
  )
  if (r.code !== 0) throw new Error(`listing workspaces failed: ${r.out.trim().slice(0, 300)}`)
  return r.out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => UUID_RE.test(l))
}

function putReindex(port: number, token: string): Promise<number> {
  const body = JSON.stringify({ token })
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'PUT',
        path: '/api/v1/reindex',
        agent: false,
        timeout: 60_000,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          authorization: `Bearer ${token}`
        }
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.on('timeout', () => req.destroy(new Error('reindex request timed out')))
    req.on('error', reject)
    req.end(body)
  })
}

let running: Promise<void> | null = null

export function reindexAllWorkspacesOnce(cfg: AppConfig, fulltextPort: number): Promise<void> {
  if (running) return running
  running = (async () => {
    const marker = join(dataDir(), REINDEX_MARKER)
    if (existsSync(marker)) return
    if (!cfg.secret) throw new Error('no server secret')
    if (!fulltextPort) throw new Error('fulltext port unknown')
    const workspaces = await listWorkspaces()
    const failed: string[] = []
    for (const ws of workspaces) {
      try {
        const status = await putReindex(fulltextPort, systemToken(cfg.secret, ws))
        if (status < 200 || status >= 300) failed.push(`${ws}: HTTP ${status}`)
      } catch (err) {
        failed.push(`${ws}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (failed.length) throw new Error(`reindex not accepted for ${failed.join('; ')}`)
    writeFileSync(marker, `${new Date().toISOString()} ${workspaces.length} workspace(s)\n`)
    console.log('[huly] fulltext full reindex requested for', workspaces.length, 'workspace(s)')
  })().finally(() => {
    running = null
  })
  return running
}
