import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { dataDir } from './paths.ts'

export type AppConfig = {
  redpanda: string
  elasticsearch: string
  secret: string
  minioUser: string
  minioPassword: string
}

const DEFAULTS: Omit<AppConfig, 'secret' | 'minioPassword'> = {
  redpanda: '127.0.0.1:9092',
  elasticsearch: 'http://127.0.0.1:9200',
  minioUser: 'huly'
}

export function configPath(): string {
  return join(dataDir(), 'config.json')
}

export function loadConfig(): AppConfig {
  mkdirSync(dataDir(), { recursive: true })
  const path = configPath()
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<AppConfig>
    const cfg: AppConfig = {
      redpanda: raw.redpanda || DEFAULTS.redpanda,
      elasticsearch: raw.elasticsearch || DEFAULTS.elasticsearch,
      secret: raw.secret || randomBytes(24).toString('hex'),
      minioUser: raw.minioUser || DEFAULTS.minioUser,
      minioPassword: raw.minioPassword || randomBytes(18).toString('hex')
    }
    if (!raw.secret || !raw.minioPassword) saveConfig(cfg)
    return cfg
  }
  const cfg: AppConfig = {
    ...DEFAULTS,
    secret: randomBytes(24).toString('hex'),
    minioPassword: randomBytes(18).toString('hex')
  }
  saveConfig(cfg)
  return cfg
}

export function saveConfig(cfg: AppConfig): void {
  mkdirSync(dataDir(), { recursive: true })
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + '\n')
}

export function parseRedpanda(addr: string): { host: string; port: number } {
  const trimmed = addr.trim().replace(/^kafka:\/\//, '')
  const host = trimmed.includes(']:')
    ? trimmed.slice(1, trimmed.lastIndexOf(']:'))
    : trimmed.split(':')[0]
  const portStr = trimmed.includes(']:')
    ? trimmed.slice(trimmed.lastIndexOf(']:') + 2)
    : trimmed.includes(':')
      ? trimmed.split(':').slice(1).join(':')
      : '9092'
  const port = parseInt(portStr, 10)
  if (!host || !Number.isFinite(port)) throw new Error(`invalid Redpanda address: ${addr}`)
  return { host, port }
}
