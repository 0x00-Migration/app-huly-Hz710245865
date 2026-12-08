import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, vendorDir } from './paths.ts'
import { startProcess, childExitError } from './proc.ts'
import { waitTcp } from './ports.ts'
import type { AppConfig } from './config.ts'

export type MinioPorts = { api: number; console: number }

export function minioBin(): string {
  return join(vendorDir(), 'minio', 'minio')
}

export function minioDataDir(): string {
  return join(dataDir(), 'minio')
}

export async function startMinio(cfg: AppConfig, ports: MinioPorts): Promise<void> {
  const data = minioDataDir()
  mkdirSync(data, { recursive: true })
  startProcess(
    'minio',
    minioBin(),
    [
      'server',
      data,
      '--address',
      `127.0.0.1:${ports.api}`,
      '--console-address',
      `127.0.0.1:${ports.console}`
    ],
    {
      env: {
        ...process.env,
        MINIO_ROOT_USER: cfg.minioUser,
        MINIO_ROOT_PASSWORD: cfg.minioPassword,
        MINIO_BROWSER: 'off'
      },
      logName: 'minio'
    }
  )
  await waitTcp('127.0.0.1', ports.api, 60_000, {
    label: 'minio',
    running: () => childExitError('minio')
  })
}

export function storageConfig(ports: MinioPorts, cfg: AppConfig): string {
  const key = encodeURIComponent(cfg.minioUser)
  const secret = encodeURIComponent(cfg.minioPassword)
  return `minio|127.0.0.1:${ports.api}?accessKey=${key}&secretKey=${secret}`
}
