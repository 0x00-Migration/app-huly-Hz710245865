import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { vendorDir } from './paths.ts'

/**
 * Prepare the Huly front index.html for the official Live renderer.
 *
 * Official Live is libacde (Stylo + embedded V8), not Chromium / WebKit.
 * The raw front index is only 419 bytes and already has the two webpack
 * script tags, but they are written as `<script defer="defer" src="...">`.
 * On official Live, front.log showed GET /?huly_enter=1 200 419 and no
 * subsequent JS requests, while type=module snippets (New window) still ran.
 * Rewriting those tags into classic `<script src>` still left a blank page —
 * the Live window appears not to execute classic external script tags at all.
 * So we strip classic src tags and inject a type=module loader that fetches
 * each bundle in order and (0, eval)s it in global scope. Existing
 * type=module snippets are left untouched.
 */

export const STACK_FIX_STYLE = `<style id="huly-dopame-stack-fix">
  /* Huly's login wallpaper is position:fixed; on Dopame it paints over the form
     and intercepts clicks. Keep the image behind the panel. */
  img.back-image { z-index: 0 !important; pointer-events: none !important; }
  .bg-image > picture { z-index: 0; pointer-events: none !important; }
  .panel-base, .form-content { position: relative !important; z-index: 2 !important; }
</style>`

export const KANBAN_EMPTY_GROUPS_SCRIPT = `<script id="huly-dopame-kanban-empty-groups">
(function () {
  var PART = 'tracker:viewlet:IssueKanban';
  function patch(obj) {
    if (obj && typeof obj === 'object') obj.shouldShowAll = true;
    return obj;
  }
  try {
    for (var i = localStorage.length - 1; i >= 0; i--) {
      var k = localStorage.key(i);
      if (!k || k.indexOf(PART) === -1) continue;
      try {
        localStorage.setItem(k, JSON.stringify(patch(JSON.parse(localStorage.getItem(k) || 'null'))));
      } catch (e) {}
    }
    var _set = localStorage.setItem.bind(localStorage);
    localStorage.setItem = function (key, val) {
      if (key && key.indexOf(PART) !== -1) {
        try { val = JSON.stringify(patch(JSON.parse(val))); } catch (e) {}
      }
      return _set(key, val);
    };
  } catch (e) {}
})();
</script>`

export const NEW_WINDOW_SNIPPET = `<style id="huly-dopame-new-window-style">
  #huly-dopame-new-window {
    position: fixed; right: 12px; bottom: 12px; z-index: 2147483645;
    border: 0; border-radius: 8px; padding: 8px 12px; cursor: pointer;
    font: 13px/1.2 system-ui, sans-serif; color: #fff; background: #4d45e7;
    box-shadow: 0 2px 8px rgba(0,0,0,.25);
  }
  #huly-dopame-new-window[hidden] { display: none !important; }
</style>
<script type="module" id="huly-dopame-new-window-script">
try {
  const { open } = await import('acde:open');
  const btn = document.createElement('button');
  btn.id = 'huly-dopame-new-window';
  btn.type = 'button';
  btn.textContent = 'New window';
  btn.title = 'Open another Huly window (shared session)';
  btn.addEventListener('click', () => { open('huly', null, { newWindow: true }).catch((err) => console.error('[huly] open second window failed', err)); });
  document.documentElement.appendChild(btn);
} catch (err) {
  // Not running under Dopame / acdev — hide control.
}
</script>`

export function injectBefore(html: string, marker: string, snippet: string): string {
  if (html.includes(marker)) return html
  if (html.includes('</head>')) return html.replace('</head>', snippet + '</head>')
  if (html.includes('<body')) return html.replace(/<body[^>]*>/i, (m) => m + snippet)
  return snippet + html
}

const SRC_SCRIPT_RE = /<script\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>\s*<\/script>/gi

export function listExternalScriptSrcs(html: string): string[] {
  const out: string[] = []
  const re = new RegExp(SRC_SCRIPT_RE.source, 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) out.push(m[3])
  if (!out.length) {
    const m2 = /id="huly-dopame-script-loader">[\s\S]*?const srcs = (\[[\s\S]*?\]);/.exec(html)
    if (m2) {
      try {
        const parsed = JSON.parse(m2[1]) as unknown
        if (Array.isArray(parsed)) for (const s of parsed) if (typeof s === 'string') out.push(s)
      } catch {
        // ignore malformed loader payload
      }
    }
  }
  return out
}

/**
 * Strip classic external <script src> tags and inject a type=module loader
 * that loads them in order. Leaves inline and type=module snippets alone.
 *
 * Why not rewrite to bare <script src>? Official Live skipped those too
 * (blank page, no bundle GETs). A type=module loader can fetch() each
 * bundle then (0, eval) it in global scope — createElement('script')+src
 * would still be a classic external script, which this window does not run.
 */
export function normalizeFrontScripts(html: string): string {
  const srcs: string[] = []
  const stripped = html.replace(SRC_SCRIPT_RE, (_full, pre: string, _q: string, src: string, post: string) => {
    const attrs = `${pre} ${post}`
    if (/\btype\s*=\s*["']module["']/i.test(attrs)) return _full
    srcs.push(src)
    return ''
  })
  if (!srcs.length) return html
  // Array-join keeps the loader body free of nested template literals. Official
  // Live skips classic <script src>, so load via fetch then (0, eval) in global scope.
  const loader = [
    '<script type="module" id="huly-dopame-script-loader">',
    `const srcs = ${JSON.stringify(srcs)};`,
    'for (const src of srcs) {',
    '  const res = await fetch(src);',
    "  if (!res.ok) throw new Error('[huly] script fetch failed ' + src + ' ' + res.status);",
    '  const code = await res.text();',
    '  (0, eval)(code);',
    '}',
    '</script>',
  ].join('\n')
  if (stripped.includes('</body>')) return stripped.replace('</body>', `${loader}</body>`)
  return stripped + loader
}

export function prepareFrontHtml(rawHtml: string, banner = ''): string {
  let html = rawHtml.replace(/<meta\s+charset=["']utf8["']\s*\/?>/i, '<meta charset="utf-8">')
  html = injectBefore(html, 'huly-dopame-stack-fix', STACK_FIX_STYLE)
  html = injectBefore(html, 'huly-dopame-kanban-empty-groups', KANBAN_EMPTY_GROUPS_SCRIPT)
  html = injectBefore(html, 'huly-dopame-new-window-script', NEW_WINDOW_SNIPPET)
  if (banner && !html.includes('huly-dopame-banner')) {
    if (html.includes('<body')) {
      html = html.replace(/<body[^>]*>/i, (m) => m + banner)
    } else {
      html = banner + html
    }
  }
  html = normalizeFrontScripts(html)
  return html
}

export function frontIndexPath(): string {
  return join(vendorDir(), 'services', 'front', 'dist', 'index.html')
}

/** Read vendor front index.html and apply Live injections. No HTTP, no proxy. */
export function preparedEnterHtml(banner = ''): string {
  const index = frontIndexPath()
  if (!existsSync(index)) throw new Error(`missing front index ${index}`)
  return prepareFrontHtml(readFileSync(index, 'utf8'), banner)
}
