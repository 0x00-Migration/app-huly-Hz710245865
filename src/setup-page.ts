import type { ExternalStatus } from './health.ts'
import type { AppConfig } from './config.ts'
import { HULY_TAG } from './paths.ts'

export function setupPageHtml(cfg: AppConfig, status: ExternalStatus, opts?: { entered?: boolean }): string {
  const rpOk = status.redpanda.ok
  const esOk = status.elasticsearch.ok
  const ready = rpOk && esOk
  const title = ready ? 'Huly 外部服务已就绪' : '需要先启动现场安装的服务'
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #111; color: #eee; }
    main { max-width: 720px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { font-size: 1.4rem; margin: 0 0 8px; }
    p.lead { color: #bbb; }
    .card { background: #1c1c1c; border: 1px solid #333; border-radius: 12px; padding: 16px 18px; margin: 16px 0; }
    .ok { color: #7dce7d; }
    .bad { color: #f0a0a0; }
    label { display: block; margin: 12px 0 4px; font-weight: 600; }
    input { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 8px; border: 1px solid #444; background: #111; color: inherit; }
    button { margin-top: 16px; padding: 8px 14px; border-radius: 8px; border: 0; background: #3b82f6; color: white; font-weight: 600; cursor: pointer; }
    button.secondary { background: #333; margin-left: 8px; }
    code, pre { font-family: ui-monospace, monospace; }
    pre { white-space: pre-wrap; background: #000; padding: 12px; border-radius: 8px; overflow: auto; }
    .note { font-size: 0.9rem; color: #aaa; }
    a { color: #8cb4ff; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p class="lead">Huly（${escapeHtml(HULY_TAG)}）可以把 PostgreSQL、MinIO 和 hulykvs 随包拉起，但 <strong>Redpanda</strong> 和 <strong>Elasticsearch 7.11 及以后</strong> 不能打进应用包，需要你在这台机器上单独安装并启动。连不上时不会崩溃，只会停在本页并提示要先装好哪个服务。</p>

    <div class="card">
      <div>Redpanda（Kafka 协议）: <strong class="${rpOk ? 'ok' : 'bad'}">${rpOk ? '已连接' : '未连接'}</strong></div>
      <div class="note">${escapeHtml(status.redpanda.address)} — ${escapeHtml(status.redpanda.detail)}</div>
      <div style="margin-top:10px">Elasticsearch: <strong class="${esOk ? 'ok' : 'bad'}">${esOk ? '已连接' : '未连接'}</strong></div>
      <div class="note">${escapeHtml(status.elasticsearch.address)} — ${escapeHtml(status.elasticsearch.detail)}</div>
    </div>

    <form id="cfg" class="card">
      <label for="redpanda">Redpanda 地址（host:port，默认 127.0.0.1:9092）</label>
      <input id="redpanda" name="redpanda" value="${escapeAttr(cfg.redpanda)}" autocomplete="off" />
      <label for="elasticsearch">Elasticsearch URL（例如 http://127.0.0.1:9200）</label>
      <input id="elasticsearch" name="elasticsearch" value="${escapeAttr(cfg.elasticsearch)}" autocomplete="off" />
      <button type="submit">保存并重新检查</button>
      <button type="button" class="secondary" id="open-app">${ready ? '进入 Huly' : '仍进入应用（搜索可能不可用）'}</button>
      <p class="note">改了地址后，队列相关服务会按新地址重连。若实时索引仍不工作，关掉应用窗口再打开一次。</p>
    </form>

    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.1rem">需要的版本和配置</h2>
      <ul>
        <li>Redpanda：官方自托管使用 <code>v24.3.6</code> 或兼容 Kafka 协议的同版本。开发模式示例：<code>redpanda start --mode dev-container --kafka-addr 127.0.0.1:9092 --advertise-kafka-addr 127.0.0.1:9092 --smp 1</code></li>
        <li>Elasticsearch：官方自托管使用 <code>7.14.2</code>（必须是 7.11 及以后的 7.x，以匹配现有客户端）。单节点示例：<code>discovery.type=single-node</code>，并提供 <code>http://127.0.0.1:9200</code>。建议安装 <code>ingest-attachment</code> 插件，以便附件也能被检索。</li>
      </ul>
    </div>
  </main>
  <script>
    const form = document.getElementById('cfg')
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const body = {
        redpanda: document.getElementById('redpanda').value,
        elasticsearch: document.getElementById('elasticsearch').value
      }
      const res = await fetch('/__huly/api/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      if (!res.ok) {
        const t = await res.text()
        alert('保存失败：' + t)
        return
      }
      location.reload()
    })
    document.getElementById('open-app').addEventListener('click', () => {
      location.replace('/?huly_enter=1')
    })
  </script>
</body>
</html>`
}

export function bannerSnippet(status: ExternalStatus): string {
  const missing: string[] = []
  if (!status.redpanda.ok) missing.push('Redpanda（事件队列，用于把改动同步到搜索索引）')
  if (!status.elasticsearch.ok) missing.push('Elasticsearch（全文搜索）')
  if (missing.length === 0) return ''
  const text = '还没连上现场安装的服务：' + missing.join('；') + '。打开设置页填写地址。'
  return `<div id="huly-dopame-banner" style="position:sticky;top:0;z-index:2147483646;background:#7f1d1d;color:#fff;padding:8px 12px;font:14px/1.4 system-ui,sans-serif;display:flex;gap:12px;align-items:center;">
    <span style="flex:1">${escapeHtml(text)}</span>
    <a href="/__huly/setup" style="color:#fff;font-weight:700">打开设置</a>
  </div>`
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
}

function escapeAttr(s: string): string {
  return escapeHtml(s)
}
