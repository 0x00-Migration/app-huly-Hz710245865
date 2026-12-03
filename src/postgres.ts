import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { dataDir, socketsDir, vendorDir } from './paths.ts'
import { startProcess } from './proc.ts'

export const PG_USER = 'huly'
export const PG_DATABASE = 'huly'

let listenPort = 5432

export function pgPort(): number {
  return listenPort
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

export function postgresLibEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const lib = join(vendorDir(), 'postgres', 'lib')
  const path = [join(vendorDir(), 'postgres', 'bin'), base.PATH || ''].filter(Boolean).join(':')
  return {
    ...base,
    PATH: path,
    LD_LIBRARY_PATH: [lib, base.LD_LIBRARY_PATH || ''].filter(Boolean).join(':')
  }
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

export function initAndStartPostgres(port: number): void {
  listenPort = port
  const data = pgDataDir()
  const sock = pgSocketDir()
  const env = postgresLibEnv()
  mkdirSync(sock, { recursive: true })
  if (!existsSync(join(data, 'PG_VERSION'))) {
    console.log('[huly] initializing PostgreSQL in', data)
    mkdirSync(data, { recursive: true })
    const pwfile = join(dataDir(), 'pg.pw')
    writeFileSync(pwfile, 'huly-local\n')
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

export async function waitPostgres(timeoutMs = 30_000): Promise<void> {
  const start = Date.now()
  const env = postgresLibEnv()
  const sock = pgSocketDir()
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
