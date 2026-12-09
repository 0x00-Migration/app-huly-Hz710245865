import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { vendorDir, preloadFile, HULY_VERSION, publicOrigin, publicWsOrigin } from './paths.ts'
import { startProcess, stopOne, childExitError, logTailSuffix } from './proc.ts'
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

/** Keys that bundled Node/Rust services fetch from. Must never contain acde.local. */
export const SERVER_FETCH_ENV_KEYS = [
  'ACCOUNTS_URL',
  'ACCOUNTS_URL_INTERNAL',
  'STATS_URL',
  'STATS_API',
  'REKONI_URL',
  'COLLABORATOR_URL',
  'FULLTEXT_URL',
  'FULLTEXT_DB_URL',
  'ELASTIC_URL',
  'UPLOAD_URL',
  'FILES_URL',
  'GMAIL_URL',
  'CALENDAR_URL',
  'TELEGRAM_URL'
] as const

/**
 * Official Live's sandbox netns cannot resolve acde.local (EAI_AGAIN).
 * Intra-stack fetches must use 127.0.0.1:<port>. Client-facing URLs belong
 * only in rewritten /config.json, and in TRANSACTOR_URL's external half
 * (returned to the browser) plus FRONT_URL (invite/login links, not fetched
 * by the bundled services on the login path).
 */
export function serverFetchUrlViolations(env: NodeJS.ProcessEnv): string[] {
  const hits: string[] = []
  for (const key of SERVER_FETCH_ENV_KEYS) {
    const value = env[key] ?? ''
    if (value.includes('acde.local')) hits.push(`${key}=${value}`)
  }
  const transactor = env.TRANSACTOR_URL ?? ''
  const internal = transactor.split(';')[0] ?? ''
  if (internal.includes('acde.local')) hits.push(`TRANSACTOR_URL.internal=${internal}`)
  return hits
}

export function commonServiceEnv(
  cfg: AppConfig,
  ports: ServicePorts,
  minio: MinioPorts
): NodeJS.ProcessEnv {
  const publicHttp = publicOrigin()
  const publicWs = publicWsOrigin(publicHttp)
  const accounts = `http://127.0.0.1:${ports.account}`
  const transactorWs = `ws://127.0.0.1:${ports.transactor}`
  const collaboratorWs = `ws://127.0.0.1:${ports.collaborator}`
  const rekoni = `http://127.0.0.1:${ports.rekoni}`
  const stats = `http://127.0.0.1:${ports.stats}`
  const fulltext = `http://127.0.0.1:${ports.fulltext}`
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
    // Client-facing links only (account invite / transactor metadata). Not fetched by stats/rekoni/workspace.
    FRONT_URL: publicHttp,
    ACCOUNTS_URL: accounts,
    ACCOUNTS_URL_INTERNAL: accounts,
    // internal;external — account returns the second half to the browser.
    TRANSACTOR_URL: `${transactorWs};${publicWs}/_transactor`,
    COLLABORATOR_URL: collaboratorWs,
    FULLTEXT_URL: fulltext,
    FULLTEXT_DB_URL: cfg.elasticsearch.replace(/\/$/, ''),
    ELASTIC_INDEX_NAME: 'huly_storage_index',
    ELASTIC_URL: cfg.elasticsearch.replace(/\/$/, ''),
    REKONI_URL: rekoni,
    // Workspace/transactor/rekoni read STATS_URL (not STATS_API) and fetch it.
    STATS_URL: stats,
    STATS_API: stats,
    UPLOAD_URL: '/files',
    GMAIL_URL: '',
    CALENDAR_URL: '',
    TELEGRAM_URL: '',
    LOVE_ENDPOINT: '',
    DISABLED_FEATURES: 'auto-translate,mailboxes',
    TITLE: 'Huly',
    DEFAULT_LANGUAGE: 'en',
    LAST_NAME_FIRST: 'true',
    ENABLE_CONSOLE: 'true',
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
  startProcess(name, nodeBin(), args, { env, logName: name, supervise: true })
}


/** Official Live runs the guest under TCG with two cores. Transactor (17MB)
 * and collaborator (15MB) bundles can take well over 60s to parse if they
 * start at the same time as the other Node services. */
const CORE_LISTEN_MS = 240_000

async function waitServices(
  ports: ServicePorts,
  names: readonly (keyof ServicePorts)[],
  timeoutMs: number
): Promise<void> {
  const started = Date.now()
  const results = await Promise.allSettled(
    names.map((name) =>
      waitTcp('127.0.0.1', ports[name], timeoutMs, {
        label: name,
        running: () => childExitError(name === 'kvs' ? 'hulykvs' : name)
      }).then(() => {
        console.log(
          `[huly] ${name} listening on 127.0.0.1:${ports[name]} after ${Date.now() - started}ms`
        )
      })
    )
  )
  const failures: string[] = []
  for (let i = 0; i < results.length; i++) {
    const r = results[i]
    if (r.status === 'rejected') {
      const err = r.reason
      const msg = err instanceof Error ? err.message : String(err)
      failures.push(msg)
    }
  }
  if (failures.length === 0) return
  const tails: string[] = []
  for (const name of names) {
    const procName = name === 'kvs' ? 'hulykvs' : String(name)
    const tail = logTailSuffix(procName)
    if (tail) tails.push(tail)
  }
  const extra = tails.length ? `\n${tails.join('\n')}` : ''
  throw new Error(
    `bundled services failed to listen within ${timeoutMs}ms: ${failures.join(' | ')}${extra}`
  )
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
      logName: 'hulykvs',
      supervise: true
    }
  )
}

/** Bundled services that hold a Kafka (Redpanda) client built from QUEUE_CONFIG at start. */
export const QUEUE_SERVICES = ['transactor', 'workspace'] as const
export type QueueServiceName = (typeof QUEUE_SERVICES)[number]

export function startQueueService(
  name: QueueServiceName,
  cfg: AppConfig,
  ports: ServicePorts,
  minio: MinioPorts
): void {
  const env = commonServiceEnv(cfg, ports, minio)
  if (name === 'transactor') {
    startNodeService('transactor', serviceDir('transactor'), [], {
      ...env,
      SERVER_PORT: String(ports.transactor),
      MODEL_JSON: join(serviceDir('transactor'), 'model.json'),
      ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`
    })
    return
  }
  const initDir = join(serviceDir('workspace'), 'init-scripts')
  startNodeService('workspace', serviceDir('workspace'), [], {
    ...env,
    ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`,
    INIT_REPO_DIR: existsSync(initDir) ? initDir : undefined
  })
}

/**
 * Wait until the restarted transactor listens, then make sure the processes
 * listening are really OUR new children: if an old transactor (e.g. started
 * by a previous owner) still held the port, the new one dies with EADDRINUSE
 * while the port probe happily succeeds against the old one.
 */
export async function waitTransactor(ports: ServicePorts): Promise<void> {
  await waitServices(ports, ['transactor'], CORE_LISTEN_MS)
  await new Promise((r) => setTimeout(r, 2_000))
  for (const name of QUEUE_SERVICES) {
    const died = childExitError(name)
    if (died) throw died
  }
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
  // Wave 1: smaller services first so the 17MB transactor bundle is not
  // starved on TCG. Account must be up before later clients talk to it.
  await waitServices(ports, ['account', 'stats', 'rekoni', 'kvs'], CORE_LISTEN_MS)

  startQueueService('transactor', cfg, ports, minio)
  startNodeService('collaborator', serviceDir('collaborator'), [], {
    ...env,
    COLLABORATOR_PORT: String(ports.collaborator),
    ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`,
    SERVICE_ID: 'collaborator-service'
  })
  startQueueService('workspace', cfg, ports, minio)
  startNodeService('front', serviceDir('front'), [], {
    ...env,
    SERVER_PORT: String(ports.front),
    PUBLIC_DIR: serviceDir('front'),
    // Browser ACCOUNTS_URL comes from rewritten /config.json, not this env.
    ACCOUNTS_URL: `http://127.0.0.1:${ports.account}`,
    ACCOUNTS_URL_INTERNAL: `http://127.0.0.1:${ports.account}`
  })

  await waitServices(ports, ['transactor', 'collaborator', 'front'], CORE_LISTEN_MS)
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
  await waitTcp('127.0.0.1', ports.fulltext, CORE_LISTEN_MS, {
    label: 'fulltext',
    running: () => childExitError('fulltext')
  })
}

export function stopFulltext(): void {
  stopOne('fulltext')
}

