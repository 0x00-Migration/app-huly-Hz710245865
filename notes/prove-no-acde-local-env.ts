/**
 * Fail if bundled service env would make children fetch acde.local.
 * Official Live's sandbox netns cannot resolve that name (EAI_AGAIN).
 * Only TRANSACTOR_URL's external half and FRONT_URL may use the public origin.
 *
 * Usage: bun notes/prove-no-acde-local-env.ts
 */
import { mkdirSync } from 'node:fs'
import { commonServiceEnv, serverFetchUrlViolations } from '../src/services.ts'
import type { AppConfig } from '../src/config.ts'
import type { ServicePorts } from '../src/services.ts'
import type { MinioPorts } from '../src/minio.ts'

const cfg: AppConfig = {
  redpanda: '127.0.0.1:19092',
  elasticsearch: 'http://127.0.0.1:19200',
  secret: 'test-secret',
  minioUser: 'huly',
  minioPassword: 'test-pass'
}

const ports: ServicePorts = {
  account: 31001,
  transactor: 31002,
  collaborator: 31003,
  front: 31004,
  fulltext: 31005,
  stats: 31006,
  rekoni: 31007,
  kvs: 31008
}

const minio: MinioPorts = { api: 31009, console: 31010 }

// Official Live (and ...process.env) may inherit public-origin URL vars.
process.env.STATS_URL = 'http://acde.local/_stats'
process.env.STATS_API = 'http://acde.local/_stats'
process.env.ACCOUNTS_URL = 'http://acde.local/_accounts'
process.env.REKONI_URL = 'http://acde.local/_rekoni'
process.env.COLLABORATOR_URL = 'ws://acde.local/_collaborator'
process.env.FRONT_URL = 'http://acde.local'
process.env.GMAIL_URL = 'http://acde.local/_gmail'
process.env.CALENDAR_URL = 'http://acde.local/_calendar'
process.env.TELEGRAM_URL = 'http://acde.local/_telegram'
process.env.HULY_PUBLIC_ORIGIN = 'http://acde.local'

mkdirSync('/tmp/huly-adapter-check', { recursive: true })

const env = commonServiceEnv(cfg, ports, minio)
const hits = serverFetchUrlViolations(env)
const snapshot = {
  STATS_URL: env.STATS_URL,
  STATS_API: env.STATS_API,
  ACCOUNTS_URL: env.ACCOUNTS_URL,
  ACCOUNTS_URL_INTERNAL: env.ACCOUNTS_URL_INTERNAL,
  REKONI_URL: env.REKONI_URL,
  COLLABORATOR_URL: env.COLLABORATOR_URL,
  FULLTEXT_URL: env.FULLTEXT_URL,
  ELASTIC_URL: env.ELASTIC_URL,
  TRANSACTOR_URL: env.TRANSACTOR_URL,
  FRONT_URL: env.FRONT_URL,
  GMAIL_URL: env.GMAIL_URL,
  CALENDAR_URL: env.CALENDAR_URL,
  TELEGRAM_URL: env.TELEGRAM_URL
}

let failed = false
if (hits.length) {
  console.error('commonServiceEnv would call acde.local:', hits)
  failed = true
}
if (env.STATS_URL !== `http://127.0.0.1:${ports.stats}` || env.STATS_API !== env.STATS_URL) {
  console.error('STATS_URL/STATS_API must both be loopback:', env.STATS_URL, env.STATS_API)
  failed = true
}
if (env.ACCOUNTS_URL !== `http://127.0.0.1:${ports.account}`) {
  console.error('ACCOUNTS_URL is not loopback:', env.ACCOUNTS_URL)
  failed = true
}
if (env.REKONI_URL !== `http://127.0.0.1:${ports.rekoni}`) {
  console.error('REKONI_URL is not loopback:', env.REKONI_URL)
  failed = true
}
if (env.COLLABORATOR_URL !== `ws://127.0.0.1:${ports.collaborator}`) {
  console.error('COLLABORATOR_URL is not loopback:', env.COLLABORATOR_URL)
  failed = true
}
const internal = (env.TRANSACTOR_URL ?? '').split(';')[0]
const external = (env.TRANSACTOR_URL ?? '').split(';')[1] ?? ''
if (!internal.startsWith('ws://127.0.0.1:')) {
  console.error('TRANSACTOR_URL internal half is not loopback:', internal)
  failed = true
}
if (!external.includes('/_transactor')) {
  console.error('TRANSACTOR_URL external half missing /_transactor:', external)
  failed = true
}

await Bun.write(
  '/tmp/huly-adapter-check/prove-no-acde-local-env.json',
  JSON.stringify({ ok: !failed, violations: hits, snapshot }, null, 2) + '\n'
)
console.log(JSON.stringify({ ok: !failed, violations: hits, snapshot }, null, 2))
if (failed) process.exit(1)
console.log('prove-no-acde-local-env: OK')
