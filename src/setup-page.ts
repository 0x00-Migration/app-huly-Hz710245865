import type { ExternalStatus } from './health.ts'
import type { AppConfig } from './config.ts'
import { HULY_TAG } from './paths.ts'

export type SetupPageOpts = {
  entered?: boolean
  stackReady?: boolean
  stackError?: string | null
  stackStarting?: boolean
}

export function setupPageHtml(
  cfg: AppConfig,
  status: ExternalStatus,
  opts?: SetupPageOpts
): string {
  const rpOk = status.redpanda.ok
  const esOk = status.elasticsearch.ok
  const stackError = (opts?.stackError || '').trim()
  const stackReady = Boolean(opts?.stackReady) && !stackError
  const externalReady = rpOk && esOk
  const ready = externalReady && stackReady
  const title = pageTitle(stackReady, stackError, ready)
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
    button:disabled { opacity: 0.6; cursor: default; }
    a.enter-btn {
      display: inline-block; margin-top: 16px; margin-left: 8px; padding: 8px 14px;
      border-radius: 8px; background: #333; color: #fff !important; font-weight: 600;
      text-decoration: none; cursor: pointer;
    }
    a.enter-btn:focus, button:focus, input:focus {
      outline: 2px solid #8cb4ff; outline-offset: 2px;
    }
    #enter-status { margin-left: 12px; color: #bbb; }
    code, pre { font-family: ui-monospace, monospace; }
    pre { white-space: pre-wrap; background: #000; padding: 12px; border-radius: 8px; overflow: auto; }
    .note { font-size: 0.9rem; color: #aaa; }
    a { color: #8cb4ff; }
  </style>
</head>
<body>
  <main>
    <h1 id="page-title">${escapeHtml(title)}</h1>
    <p class="lead">Huly（${escapeHtml(HULY_TAG)}）可以把 PostgreSQL、MinIO 和 hulykvs 随包拉起，但 <strong>Redpanda</strong> 和 <strong>Elasticsearch 7.11 及以后</strong> 不能打进应用包，需要你在这台机器上单独安装并启动。连不上时不会崩溃，只会停在本页并提示要先装好哪个服务。</p>

    <div id="stack-card">${stackCardHtml(stackReady, stackError)}</div>

    <div class="card">
      <div>Redpanda（Kafka 协议）: <strong id="rp-ok" class="${rpOk ? 'ok' : 'bad'}">${rpOk ? '已连接' : '未连接'}</strong></div>
      <div class="note" id="rp-detail">${escapeHtml(status.redpanda.address)} — ${escapeHtml(status.redpanda.detail)}</div>
      <div style="margin-top:10px">Elasticsearch: <strong id="es-ok" class="${esOk ? 'ok' : 'bad'}">${esOk ? '已连接' : '未连接'}</strong></div>
      <div class="note" id="es-detail">${escapeHtml(status.elasticsearch.address)} — ${escapeHtml(status.elasticsearch.detail)}</div>
    </div>

    <form id="cfg" class="card">
      <label for="redpanda">Redpanda 地址（host:port，默认 127.0.0.1:9092）</label>
      <input id="redpanda" name="redpanda" value="${escapeAttr(cfg.redpanda)}" autocomplete="off" />
      <label for="elasticsearch">Elasticsearch URL（例如 http://127.0.0.1:9200）</label>
      <input id="elasticsearch" name="elasticsearch" value="${escapeAttr(cfg.elasticsearch)}" autocomplete="off" />
      <button type="submit" id="save-btn" tabindex="0">保存并重新检查</button>
      <span id="enter-slot">${enterSlotHtml(stackReady, stackError, externalReady)}</span>
      <p class="note">在 Dopame OS 上，应用经平台转发只能访问本机的 <code>127.0.0.1:9092</code> 和 <code>127.0.0.1:9200</code>（<code>acde.config.jsonc</code> 里的 <code>backend.localPorts</code>）。换成其他端口，要同时改 <code>localPorts</code> 并重新打包。</p>
      <p class="note">改了地址后，队列相关服务会按新地址重连。若实时索引仍不工作，关掉应用窗口再打开一次。保存后请等随包服务检查完成，不要整页刷新（官方系统上刷新会重启适配进程）。</p>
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
    function apply(data) {
      const external = data.external || {}
      const rp = external.redpanda || {}
      const es = external.elasticsearch || {}
      const stackError = (data.stackError || '').trim()
      const stackReady = Boolean(data.stackReady) && !stackError
      const externalReady = Boolean(rp.ok) && Boolean(es.ok)
      const ready = externalReady && stackReady
      const title = stackError
        ? 'Huly 随包服务启动失败'
        : !stackReady
          ? 'Huly 随包服务尚未就绪'
          : ready
            ? 'Huly 外部服务已就绪'
            : '需要先启动现场安装的服务'
      document.title = title
      document.getElementById('page-title').textContent = title
      document.getElementById('stack-card').innerHTML = stackCard(stackReady, stackError)
      setConn('rp-ok', 'rp-detail', rp)
      setConn('es-ok', 'es-detail', es)
      updateEnterSlot(stackReady, stackError, externalReady)
      bindEnter()
    }
    function setConn(okId, detailId, s) {
      const ok = document.getElementById(okId)
      ok.textContent = s.ok ? '已连接' : '未连接'
      ok.className = s.ok ? 'ok' : 'bad'
      document.getElementById(detailId).textContent = (s.address || '') + ' — ' + (s.detail || '')
    }
    function stackCard(stackReady, stackError) {
      if (stackError) {
        return '<div class="card"><div class="bad"><strong>随包服务没有起来</strong></div><p class="note">PostgreSQL、MinIO 或前端没有启动成功。设置页看起来可用，并不代表应用已经就绪。请先根据下面的错误处理，不要直接进入应用。</p><pre>' + escapeHtml(stackError) + '</pre></div>'
      }
      if (!stackReady) {
        return '<div class="card"><div class="bad"><strong>随包服务尚未就绪</strong></div><p class="note">还在启动，或上次启动没有成功。此页会自动复查，就绪后会出现进入按钮。现场的 Redpanda / Elasticsearch 连不上不会挡住随包服务就绪。</p></div>'
      }
      return ''
    }
    function enterLabel(externalReady) {
      return externalReady ? '进入 Huly' : '仍进入应用（搜索可能不可用）'
    }
    function enterSlot(stackReady, stackError, externalReady) {
      if (stackError || !stackReady) {
        return '<p class="note" id="enter-note">随包服务没有就绪时不能进入应用，否则只会看到前端不可用。正在复查…</p>'
      }
      const label = enterLabel(externalReady)
      return '<a href="/__huly/enter" class="enter-btn" id="open-app" tabindex="0">' + label + '</a>' +
        '<span id="enter-status" aria-live="polite"></span>' +
        '<p class="note" id="enter-hint">键盘：Tab 到上面的进入链接后按 Enter。也可在终端执行：<code>acdes open --app huly /__huly/enter</code></p>'
    }
    function updateEnterSlot(stackReady, stackError, externalReady) {
      const slot = document.getElementById('enter-slot')
      const current = document.getElementById('open-app')
      const wantLink = stackReady && !stackError
      if (wantLink && current && current.getAttribute('href') === '/__huly/enter') {
        if (current.dataset.entering !== '1') current.textContent = enterLabel(externalReady)
        return
      }
      slot.innerHTML = enterSlot(stackReady, stackError, externalReady)
    }
    function escapeHtml(s) {
      return String(s).replace(/[&<>"]/g, function (c) {
        return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]
      })
    }
    async function fetchStatus() {
      const res = await fetch('/__huly/api/status')
      if (!res.ok) throw new Error('status ' + res.status)
      return res.json()
    }
    async function refresh() {
      try {
        apply(await fetchStatus())
      } catch (err) {
        console.error('[huly] status refresh failed', err)
      }
    }
    async function waitUntilBundledReady() {
      for (let i = 0; i < 180; i++) {
        const data = await fetchStatus()
        apply(data)
        if (data.stackError) throw new Error(String(data.stackError))
        if (data.stackReady) return data
        await new Promise(function (r) { setTimeout(r, 2000) })
      }
      throw new Error('等待随包服务就绪超时')
    }
    function bindEnter() {
      const openBtn = document.getElementById('open-app')
      if (!openBtn || openBtn.dataset.bound === '1') return
      openBtn.dataset.bound = '1'
      openBtn.addEventListener('click', function () {
        openBtn.dataset.entering = '1'
        openBtn.textContent = '正在进入…'
        const st = document.getElementById('enter-status')
        if (st) st.textContent = '正在打开应用页面，请稍候'
      })
    }
    const form = document.getElementById('cfg')
    form.addEventListener('submit', async function (e) {
      e.preventDefault()
      const saveBtn = document.getElementById('save-btn')
      saveBtn.disabled = true
      try {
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
        // Do not location.reload() — on official acdes a reload restarts the
        // adapter and used to hide enter-app behind a stale "尚未就绪" page.
        await waitUntilBundledReady()
      } catch (err) {
        alert('保存或检查失败：' + (err && err.message ? err.message : err))
      } finally {
        saveBtn.disabled = false
      }
    })
    bindEnter()
    setInterval(refresh, 2000)
  </script>
</body>
</html>`
}

function pageTitle(stackReady: boolean, stackError: string, allReady: boolean): string {
  if (stackError) return 'Huly 随包服务启动失败'
  if (!stackReady) return 'Huly 随包服务尚未就绪'
  return allReady ? 'Huly 外部服务已就绪' : '需要先启动现场安装的服务'
}

function stackCardHtml(stackReady: boolean, stackError: string): string {
  if (stackError) {
    return `<div class="card"><div class="bad"><strong>随包服务没有起来</strong></div><p class="note">PostgreSQL、MinIO 或前端没有启动成功。设置页看起来可用，并不代表应用已经就绪。请先根据下面的错误处理，不要直接进入应用。</p><pre>${escapeHtml(stackError)}</pre></div>`
  }
  if (!stackReady) {
    return `<div class="card"><div class="bad"><strong>随包服务尚未就绪</strong></div><p class="note">还在启动，或上次启动没有成功。此页会自动复查，就绪后会出现进入按钮。现场的 Redpanda / Elasticsearch 连不上不会挡住随包服务就绪。</p></div>`
  }
  return ''
}

function enterSlotHtml(stackReady: boolean, stackError: string, externalReady: boolean): string {
  if (stackError || !stackReady) {
    return '<p class="note" id="enter-note">随包服务没有就绪时不能进入应用，否则只会看到前端不可用。正在复查…</p>'
  }
  const label = externalReady ? '进入 Huly' : '仍进入应用（搜索可能不可用）'
  return `<a href="/__huly/enter" class="enter-btn" id="open-app" tabindex="0">${label}</a><span id="enter-status" aria-live="polite"></span><p class="note" id="enter-hint">键盘：Tab 到上面的进入链接后按 Enter。也可在终端执行：<code>acdes open --app huly /__huly/enter</code></p>`
}

export function enterWaitPageHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>正在启动随包服务</title>
  <style>
    :root { color-scheme: light dark; }
    body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #111; color: #eee; }
    main { max-width: 640px; margin: 0 auto; padding: 48px 20px; }
    .note { color: #aaa; }
    a { color: #8cb4ff; }
    pre { white-space: pre-wrap; background: #000; padding: 12px; border-radius: 8px; }
  </style>
</head>
<body>
  <main>
    <h1>正在启动随包服务</h1>
    <p class="note" id="msg">请稍候。官方系统上 PostgreSQL、MinIO 和前端可能需要几分钟。就绪后会自动进入应用。</p>
    <p><a href="/__huly/enter" id="open-app" tabindex="0">就绪后点此进入</a> · <a href="/__huly/setup">打开设置</a></p>
    <pre id="err" hidden></pre>
  </main>
  <script>
    async function tick() {
      try {
        const ac = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
        const res = await fetch('/__huly/api/status', ac ? { signal: ac } : undefined)
        if (!res.ok) throw new Error('HTTP ' + res.status)
        const data = await res.json()
        if (data.stackError) {
          document.getElementById('msg').textContent = '随包服务启动失败。请打开设置查看原因。'
          const err = document.getElementById('err')
          err.hidden = false
          err.textContent = String(data.stackError)
          return
        }
        if (data.stackReady) {
          document.getElementById('msg').textContent = '正在进入…'
          location.replace('/__huly/enter')
          return
        }
      } catch (err) {
        document.getElementById('msg').textContent = '还在等待适配进程：' + (err && err.message ? err.message : err)
      }
      setTimeout(tick, 2000)
    }
    tick()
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
