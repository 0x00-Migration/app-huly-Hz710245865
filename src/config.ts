import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, existsSync } from 'node:fs'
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

function backupPath(): string {
  return configPath() + '.bak'
}

function parseFile(path: string): Partial<AppConfig> | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<AppConfig>
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

/**
 * config.json holds the token secret and the MinIO root password. Silently
 * regenerating them after a torn write would log everyone out and lock the
 * app out of its own object store, so a broken file is restored from the
 * last good copy (config.json.bak) or reported — never replaced with fresh keys.
 */
export function loadConfig(): AppConfig {
  mkdirSync(dataDir(), { recursive: true })
  const path = configPath()
  if (existsSync(path)) {
    let raw = parseFile(path)
    if (!raw) {
      const bak = existsSync(backupPath()) ? parseFile(backupPath()) : null
      try {
        copyFileSync(path, `${path}.broken-${Date.now()}`)
      } catch {
        // ignore
      }
      if (!bak) {
        throw new Error(
          `${path} is not valid JSON and there is no usable backup. It holds the login secret and the MinIO password, so it is not regenerated automatically. Fix the file, or delete the whole app data directory to start over.`
        )
      }
      console.error('[huly] config.json was unreadable; restored from config.json.bak')
      raw = bak
    }
    const cfg: AppConfig = {
      redpanda: typeof raw.redpanda === 'string' && raw.redpanda.trim() ? raw.redpanda.trim() : DEFAULTS.redpanda,
      elasticsearch:
        typeof raw.elasticsearch === 'string' && raw.elasticsearch.trim() ? raw.elasticsearch.trim() : DEFAULTS.elasticsearch,
      secret: raw.secret || randomBytes(24).toString('hex'),
      minioUser: raw.minioUser || DEFAULTS.minioUser,
      minioPassword: raw.minioPassword || randomBytes(18).toString('hex')
    }
    if (!raw.secret || !raw.minioPassword || parseFile(path) == null) saveConfig(cfg)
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

/** Atomic write (tmp + rename) and keep the previous good file as config.json.bak. */
export function saveConfig(cfg: AppConfig): void {
  mkdirSync(dataDir(), { recursive: true })
  const path = configPath()
  if (existsSync(path) && parseFile(path)) {
    try {
      copyFileSync(path, backupPath())
    } catch {
      // ignore
    }
  }
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

/** mtime of config.json (0 if missing); lets the owner notice edits made from another window. */
export function configMtime(): number {
  try {
    return statSync(configPath()).mtimeMs
  } catch {
    return 0
  }
}

const HOST_RE = /^[0-9A-Za-z.-]+$/

export function parseRedpanda(addr: string): { host: string; port: number } {
  const trimmed = String(addr ?? '').trim().replace(/^kafka:\/\//, '')
  let host: string
  let portStr: string
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end < 0) throw new Error(`invalid Redpanda address: ${addr}`)
    host = trimmed.slice(1, end)
    const rest = trimmed.slice(end + 1)
    portStr = rest.startsWith(':') ? rest.slice(1) : rest === '' ? '9092' : 'x'
    if (!/^[0-9a-fA-F:]+$/.test(host)) throw new Error(`invalid Redpanda address: ${addr}`)
  } else {
    const parts = trimmed.split(':')
    if (parts.length > 2) throw new Error(`invalid Redpanda address: ${addr} (use host:port)`)
    host = parts[0]
    portStr = parts.length === 2 ? parts[1] : '9092'
    if (!HOST_RE.test(host)) throw new Error(`invalid Redpanda address: ${addr} (use host:port)`)
  }
  if (!/^\d{1,5}$/.test(portStr)) throw new Error(`invalid Redpanda port in ${addr}`)
  const port = Number(portStr)
  if (!host || port < 1 || port > 65535) throw new Error(`invalid Redpanda address: ${addr}`)
  return { host, port }
}

export function parseElasticsearch(url: string): URL {
  let u: URL
  try {
    u = new URL(String(url ?? '').trim())
  } catch {
    throw new Error(`invalid Elasticsearch URL: ${url} (e.g. http://127.0.0.1:9200)`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`invalid Elasticsearch URL: ${url} (must start with http:// or https://)`)
  }
  return u
}
