import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { vendorDir, preloadFile, HULY_VERSION, publicOrigin, publicWsOrigin } from './paths.ts'
import { startProcess, stopOne } from './proc.ts'
import { waitTcp } from './ports.ts'
import type { AppConfig } from './config.ts'
import { pgUrl } from './postgres.ts'
import type { MinioPorts } from './minio.ts'
import { storageConfig } from './minio.ts'

export type ServicePorts = {
  account: number
  transactor: number
  collaborator: number
  front: number
  fulltext: number
  stats: number
  rekoni: number
  kvs: number
}

function nodeBin(): string {
  return process.execPath.includes('bun') ? (process.env.NODE || 'node') : process.execPath
}


function serviceDir(name: string): string {
  return join(vendorDir(), 'services', name)
}

export function commonServiceEnv(
  cfg: AppConfig,
  ports: ServicePorts,
  minio: MinioPorts
): NodeJS.ProcessEnv {
  const origin = publicOrigin()
  const ws = publicWsOrigin(origin)
  const db = pgUrl()
  const storage = storageConfig(minio, cfg)
  const queue = cfg.redpanda
  return {
    ...process.env,
    NODE_ENV: 'production',
    SERVER_SECRET: cfg.secret,
    SECRET: cfg.secret,
    DB_URL: db,
    ACCOUNTS_DB_URL: db,
    STORAGE_CONFIG: storage,
    QUEUE_CONFIG: queue,
    COMMUNICATION_API_ENABLED: 'false',
    MODEL_ENABLED: '*',
    MODEL_VERSION: HULY_VERSION,
    VERSION: HULY_VERSION,
    FRONT_URL: origin,
    ACCOUNTS_URL: `${origin}/_accounts`,
    ACCOUNTS_URL_INTERNAL: `http://127.0.0.1:${ports.account}`,
    TRANSACTOR_URL: `ws://127.0.0.1:${ports.transactor};${ws}/_transactor`,
    COLLABORATOR_URL: `${ws}/_collaborator`,
    FULLTEXT_URL: `http://127.0.0.1:${ports.fulltext}`,
    FULLTEXT_DB_URL: cfg.elasticsearch.replace(/\/$/, ''),
    ELASTIC_INDEX_NAME: 'huly_storage_index',
    ELASTIC_URL: cfg.elasticsearch.replace(/\/$/, ''),
    REKONI_URL: `${origin}/_rekoni`,
    STATS_URL: `${origin}/_stats`,
    STATS_API: `${origin}/_stats`,
    UPLOAD_URL: '/files',
    GMAIL_URL: `${origin}/_gmail`,
    CALENDAR_URL: `${origin}/_calendar`,
    TELEGRAM_URL: `${origin}/_telegram`,
    LOVE_ENDPOINT: '',
    DISABLED_FEATURES: 'auto-translate,mailboxes',
    TITLE: 'Huly',
    DEFAULT_LANGUAGE: 'en',
    LAST_NAME_FIRST: 'true',
    ENABLE_CONSOLE: 'true',
    // Keep service working files (logs under cwd) in the app data dir; binaries stay in vendor.
  }
}

function startNodeService(
  name: string,
  dir: string,
  extraArgs: string[],
  env: NodeJS.ProcessEnv
): void {
  const bundle = join(dir, 'bundle.js')
  if (!existsSync(bundle)) throw new Error(`missing ${bundle}`)
  const preload = preloadFile()
  const args = ['--require', preload, ...extraArgs, bundle]
  startProcess(name, nodeBin(), args, { env, logName: name })
}

export function startHulykvs(cfg: AppConfig, port: number): void {
  const bin = join(vendorDir(), 'hulykvs', 'hulykvs')
  if (!existsSync(bin)) throw new Error(`missing ${bin}`)
  startProcess(
    'hulykvs',
    bin,
    [],
    {
      env: {
        ...process.env,
        HULY_DB_CONNECTION: pgUrl(),
        HULY_TOKEN_SECRET: cfg.secret,
        HULY_BIND_HOST: '127.0.0.1',
        HULY_BIND_PORT: String(port)
      },
      logName: 'hulykvs'
    }
  )
}

export async function startCoreServices(
  cfg: AppConfig,
  ports: ServicePorts,
  minio: MinioPorts
): Promise<void> {
  const env = commonServiceEnv(cfg, ports, minio)
  startHulykvs(cfg, ports.kvs)
  startNodeService('stats', serviceDir('stats'), [], {
    ...env,
    PORT: String(ports.stats)
  })
  startNodeService('rekoni', serviceDir('rekoni'), [], {
    ...env,
    PORT: String(ports.rekoni),
    SERVICE_ID: 'rekoni-service'
  })
  startNodeService('account', serviceDir('account'), [], {
    ...env,
    SERVER_PORT: String(ports.account),
    ACCOUNT_PORT: String(ports.account)
  })
  startNodeService('transactor', serviceDir('transactor'), [], {
    ...env,
    SERVER_PORT: String(ports.transactor),
    MODEL_JSON: join(serviceDir('transactor'), 'model.json'),
    ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`
  })
  startNodeService('collaborator', serviceDir('collaborator'), [], {
    ...env,
    COLLABORATOR_PORT: String(ports.collaborator),
    ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`,
    SERVICE_ID: 'collaborator-service'
  })
  const initDir = join(serviceDir('workspace'), 'init-scripts')
  startNodeService('workspace', serviceDir('workspace'), [], {
    ...env,
    ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`,
    INIT_REPO_DIR: existsSync(initDir) ? initDir : undefined
  })
  startNodeService('front', serviceDir('front'), [], {
    ...env,
    SERVER_PORT: String(ports.front),
    PUBLIC_DIR: serviceDir('front'),
    // Front talks to account both publicly (browser) and internally.
    ACCOUNTS_URL: `${publicOrigin()}/_accounts`,
    ACCOUNTS_URL_INTERNAL: `http://127.0.0.1:${ports.account}`
  })

  await Promise.all([
    waitTcp('127.0.0.1', ports.account, 60_000),
    waitTcp('127.0.0.1', ports.transactor, 60_000),
    waitTcp('127.0.0.1', ports.collaborator, 60_000),
    waitTcp('127.0.0.1', ports.front, 60_000),
    waitTcp('127.0.0.1', ports.stats, 60_000),
    waitTcp('127.0.0.1', ports.rekoni, 60_000),
    waitTcp('127.0.0.1', ports.kvs, 60_000)
  ])
}

export async function startFulltext(
  cfg: AppConfig,
  ports: ServicePorts,
  minio: MinioPorts
): Promise<void> {
  const env = commonServiceEnv(cfg, ports, minio)
  startNodeService('fulltext', serviceDir('fulltext'), ['--expose-gc'], {
    ...env,
    PORT: String(ports.fulltext),
    MODEL_JSON: join(serviceDir('fulltext'), 'model.json'),
    ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`,
    REKONI_URL: `http://127.0.0.1:${ports.rekoni}`
  })
  await waitTcp('127.0.0.1', ports.fulltext, 60_000)
}

export function stopFulltext(): void {
  stopOne('fulltext')
}

