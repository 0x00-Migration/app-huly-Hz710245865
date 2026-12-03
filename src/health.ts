import net from 'node:net'
import { parseRedpanda, type AppConfig } from './config.ts'

export type ExternalStatus = {
  redpanda: { ok: boolean; address: string; detail: string }
  elasticsearch: { ok: boolean; address: string; detail: string }
}

export async function checkRedpanda(address: string): Promise<{ ok: boolean; detail: string }> {
  const { host, port } = parseRedpanda(address)
  try {
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect({ host, port }, () => {
        sock.end()
        resolve()
      })
      sock.setTimeout(3000, () => {
        sock.destroy()
        reject(new Error(`timeout connecting to ${host}:${port}`))
      })
      sock.on('error', reject)
    })
    return { ok: true, detail: `connected to ${host}:${port}` }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

export async function checkElasticsearch(url: string): Promise<{ ok: boolean; detail: string }> {
  const base = url.replace(/\/$/, '')
  try {
    const res = await fetch(`${base}/_cluster/health`, { signal: AbortSignal.timeout(4000) })
    const text = await res.text()
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}: ${text.slice(0, 200)}` }
    let status = 'unknown'
    try {
      status = (JSON.parse(text) as { status?: string }).status ?? 'unknown'
    } catch {
      // ignore
    }
    if (status === 'red') return { ok: false, detail: `cluster status is red` }
    return { ok: true, detail: `cluster status ${status}` }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

export async function checkExternal(cfg: AppConfig): Promise<ExternalStatus> {
  const [redpanda, elasticsearch] = await Promise.all([
    checkRedpanda(cfg.redpanda),
    checkElasticsearch(cfg.elasticsearch)
  ])
  return {
    redpanda: { ...redpanda, address: cfg.redpanda },
    elasticsearch: { ...elasticsearch, address: cfg.elasticsearch }
  }
}
