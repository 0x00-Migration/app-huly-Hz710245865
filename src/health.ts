import { probeOne } from './probe.ts'
import { parseRedpanda, parseElasticsearch, type AppConfig } from './config.ts'

export type ExternalStatus = {
  redpanda: { ok: boolean; address: string; detail: string }
  elasticsearch: { ok: boolean; address: string; detail: string }
}

/**
 * Kafka-protocol check (ApiVersions), not just a TCP accept: a forwarder or
 * an unrelated listener on the port used to show "已连接" and made the queue
 * restart logic think the broker was usable. Never throws (an invalid address
 * used to throw out of every status request and the setup page).
 */
export async function checkRedpanda(address: string): Promise<{ ok: boolean; detail: string }> {
  let host: string
  let port: number
  try {
    ;({ host, port } = parseRedpanda(address))
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
  const r = await probeOne({ kind: 'kafka', host, port }, 3)
  if (r.ok) return { ok: true, detail: `Kafka API answered at ${host}:${port}` }
  return { ok: false, detail: `${host}:${port}: ${r.error || 'no Kafka response'}` }
}

function esVerdict(status: number, text: string): { ok: boolean; detail: string } {
  if (status < 200 || status >= 300) return { ok: false, detail: `HTTP ${status}: ${text.slice(0, 200)}` }
  let health = 'unknown'
  try {
    health = (JSON.parse(text) as { status?: string }).status ?? 'unknown'
  } catch {
    // ignore
  }
  if (health === 'red') return { ok: false, detail: 'cluster status is red' }
  return { ok: true, detail: `cluster status ${health}` }
}

/**
 * http:// is checked with the unhooked python probe (no HTTP_PROXY: the
 * official Live system proxy refuses loopback); https:// falls back to fetch.
 */
export async function checkElasticsearch(url: string): Promise<{ ok: boolean; detail: string }> {
  let u: URL
  try {
    u = parseElasticsearch(url)
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
  const base = u.toString().replace(/\/$/, '')
  if (u.protocol === 'http:' && !u.username) {
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const port = Number(u.port || 80)
    const path = `${u.pathname.replace(/\/$/, '')}/_cluster/health`
    const r = await probeOne({ kind: 'http', host, port, path }, 4)
    if (!r.ok) return { ok: false, detail: `${host}:${port}: ${r.error}` }
    return esVerdict(r.status ?? 0, r.body ?? '')
  }
  try {
    const res = await fetch(`${base}/_cluster/health`, { signal: AbortSignal.timeout(4000) })
    return esVerdict(res.status, await res.text())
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
