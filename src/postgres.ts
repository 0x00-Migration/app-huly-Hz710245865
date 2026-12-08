import { chmodSync, existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { dataDir, projectDir, socketsDir, vendorDir } from './paths.ts'
import { startProcess } from './proc.ts'

export const PG_USER = 'huly'
export const PG_DATABASE = 'huly'

let listenPort = 5432

export function pgPort(): number {
  return listenPort
}

export function setPgPort(port: number): void {
  listenPort = port
}

export function postgresBin(name: string): string {
  return join(vendorDir(), 'postgres', 'bin', name)
}

export function pgDataDir(): string {
  return join(dataDir(), 'pgdata')
}

export function pgSocketDir(): string {
  return socketsDir()
}

export function pgUrl(): string {
  // postgres.js (used by Huly) parses DB_URL with the WHATWG URL API, which
  // rejects `postgresql://user@/db`. We also listen on 127.0.0.1 so the URL
  // is a normal host:port string. The process still opens an AF_UNIX socket
  // in ACDE_APP_SOCKETS for local tools.
  return `postgresql://${PG_USER}@127.0.0.1:${listenPort}/${PG_DATABASE}`
}

export function pgGeteuidShimPath(): string {
  return join(projectDir(), 'scripts', 'libpg-geteuid-shim.so')
}

function isEuidRoot(): boolean {
  try {
    return typeof process.geteuid === 'function' && process.geteuid() === 0
  } catch {
    return false
  }
}

/**
 * Environment for initdb / postgres / psql / pg_isready.
 *
 * Do not put vendor/postgres/lib on LD_LIBRARY_PATH. That directory contains
 * Debian libreadline.so.8 / libncursesw.so.6 / libtinfo.so.6. initdb runs
 * `postgres -V` via /bin/sh; on Arch (Dopame OS) sh then loads those libs and
 * crashes (`undefined symbol: rl_print_keybinding`), after which initdb
 * reports that postgres was not found. The binaries already have RUNPATH
 * $ORIGIN:$ORIGIN/../lib, so they find their own libraries without it.
 *
 * When the process is euid 0 (acdes bwrap on Live), also set LD_PRELOAD to
 * the last-resort geteuid shim. See scripts/pg-geteuid-shim.c for why
 * setuid(nobody) and unshare --map-user cannot work after --cap-drop ALL.
 */
export function postgresLibEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const path = [join(vendorDir(), 'postgres', 'bin'), base.PATH || ''].filter(Boolean).join(':')
  const env: NodeJS.ProcessEnv = { ...base, PATH: path }
  const vendorLib = join(vendorDir(), 'postgres', 'lib')
  if (env.LD_LIBRARY_PATH) {
    const cleaned = env.LD_LIBRARY_PATH.split(':')
      .filter((p) => p && p !== vendorLib && !p.endsWith('/vendor/postgres/lib'))
      .join(':')
    if (cleaned) env.LD_LIBRARY_PATH = cleaned
    else delete env.LD_LIBRARY_PATH
  }
  if (isEuidRoot()) {
    const shim = pgGeteuidShimPath()
    if (!existsSync(shim)) {
      throw new Error(
        `PostgreSQL cannot run as root, and the geteuid shim is missing at ${shim}`
      )
    }
    env.LD_PRELOAD = [shim, env.LD_PRELOAD || ''].filter(Boolean).join(':')
    if (!env.HULY_PG_FAKE_UID) env.HULY_PG_FAKE_UID = '1000'
  }
  return env
}

function writeRuntimeConf(data: string, sock: string, port: number): void {
  const extra = [
    "listen_addresses = '127.0.0.1'",
    `unix_socket_directories = '${sock}'`,
    'unix_socket_permissions = 0770',
    `port = ${port}`,
    'shared_buffers = 128MB',
    'max_connections = 80',
    "logging_collector = off"
  ].join('\n') + '\n'
  writeFileSync(join(data, 'dopame.conf'), extra)
  const conf = join(data, 'postgresql.conf')
  const cur = existsSync(conf) ? readFileSync(conf, 'utf8') : ''
  if (!cur.includes("include 'dopame.conf'")) {
    writeFileSync(conf, cur + "\ninclude 'dopame.conf'\n")
  }
  const hba = join(data, 'pg_hba.conf')
  writeFileSync(
    hba,
    [
      '# Rewritten on each start by the Dopame adapter.',
      'local   all   all                   trust',
      'host    all   all   127.0.0.1/32    trust',
      'host    all   all   ::1/128         reject',
      ''
    ].join('\n')
  )
}

function prepareDataDir(data: string): void {
  if (existsSync(join(data, 'PG_VERSION'))) return
  if (existsSync(data)) {
    // Empty leftover from a failed Live init (no PG_VERSION) would block or
    // confuse initdb; a dir that only has our mkdir is fine, but a partial
    // cluster is not. Recreate when uninitialized.
    try {
      rmSync(data, { recursive: true, force: true })
    } catch {
      // initdb will report a clear error if the dir cannot be used
    }
  }
  mkdirSync(data, { recursive: true, mode: 0o700 })
  try {
    chmodSync(data, 0o700)
  } catch {
    // ignore
  }
}

export function initAndStartPostgres(port: number): void {
  listenPort = port
  const data = pgDataDir()
  const sock = pgSocketDir()
  const env = postgresLibEnv()
  mkdirSync(sock, { recursive: true })
  try {
    chmodSync(sock, 0o777)
  } catch {
    // ignore
  }
  if (!existsSync(join(data, 'PG_VERSION'))) {
    console.log('[huly] initializing PostgreSQL in', data)
    if (isEuidRoot()) {
      console.warn(
        '[huly] running as euid 0; using last-resort geteuid LD_PRELOAD shim so initdb can start (setuid/unshare --map-user are not possible after acdes --cap-drop ALL)'
      )
    }
    prepareDataDir(data)
    const pwfile = join(dataDir(), 'pg.pw')
    writeFileSync(pwfile, 'huly-local\n')
    try {
      chmodSync(pwfile, 0o644)
    } catch {
      // ignore
    }
    const r = spawnSync(
      postgresBin('initdb'),
      [
        '--pgdata', data,
        '--username', PG_USER,
        '--encoding', 'UTF8',
        '--locale', 'C',
        '--auth-local', 'trust',
        '--auth-host', 'trust',
        '--pwfile', pwfile
      ],
      { env, encoding: 'utf8' }
    )
    if (r.error) {
      throw new Error(`initdb failed: ${r.error.message}`)
    }
    if (r.status !== 0) {
      throw new Error(`initdb failed: ${r.stderr || r.stdout}`)
    }
  }
  writeRuntimeConf(data, sock, port)
  startProcess(
    'postgres',
    postgresBin('postgres'),
    ['-D', data, '-k', sock, '-p', String(port), '-h', '127.0.0.1'],
    { env, logName: 'postgres' }
  )
}

export async function waitPostgres(timeoutMs = 60_000): Promise<void> {
  const start = Date.now()
  const env = postgresLibEnv()
  while (Date.now() - start < timeoutMs) {
    const r = spawnSync(
      postgresBin('pg_isready'),
      ['-h', '127.0.0.1', '-p', String(listenPort), '-U', PG_USER],
      { env, encoding: 'utf8' }
    )
    if (r.status === 0) {
      ensureDatabase(env)
      return
    }
    await new Promise((res) => setTimeout(res, 200))
  }
  throw new Error('PostgreSQL did not become ready')
}

function ensureDatabase(env: NodeJS.ProcessEnv): void {
  const args = ['-h', '127.0.0.1', '-p', String(listenPort), '-U', PG_USER]
  const list = spawnSync(
    postgresBin('psql'),
    [...args, '-d', 'postgres', '-Atc', "SELECT 1 FROM pg_database WHERE datname = 'huly'"],
    { env, encoding: 'utf8' }
  )
  if (list.status === 0 && list.stdout.trim().startsWith('1')) return
  const fallback = spawnSync(
    postgresBin('psql'),
    [...args, '-d', PG_DATABASE, '-Atc', 'SELECT 1'],
    { env, encoding: 'utf8' }
  )
  if (fallback.status === 0) return
  const created = spawnSync(
    postgresBin('createdb'),
    [...args, PG_DATABASE],
    { env, encoding: 'utf8' }
  )
  if (created.status !== 0) {
    throw new Error(`createdb failed: ${created.stderr || created.stdout || list.stderr}`)
  }
}
