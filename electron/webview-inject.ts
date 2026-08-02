// @ts-nocheck
// 注入到 WebContentsView 页面中的脚本：浮动工具条 + 组件选择器
// 注意：返回字符串给 executeJavaScript 执行，内部函数体运行在 webview 页面上下文，
// 编译期无法获得 webview 的全局类型，故整文件 @ts-nocheck（仅作为字符串生成器）。

function buildInjectScript(): string {
  return (
    '(' +
    function () {
      if (window.__moeInjected) {
        return
      }
      window.__moeInjected = true

      var ACCENT = '#6366f1'
      var pickerOn = false
      var overlay = null
      var overlayLabel = null
      var toolbar = null
      var pickBtn = null
      var selBtn = null
      var styleEl = null

      function sendBridge(method, payload) {
        try {
          if (window.__moeBridge && typeof window.__moeBridge[method] === 'function') {
            window.__moeBridge[method](payload)
          } else if (method === 'sendSelection' && typeof window.__sendToAI === 'function') {
            window.__sendToAI(payload.text, payload.url)
          }
        } catch (e) {
          /* ignore */
        }
      }

      function cssPath(el) {
        var parts = []
        var cur = el
        while (cur && cur.nodeType === 1 && parts.length < 5) {
          var part = cur.tagName.toLowerCase()
          if (cur.id) {
            part += '#' + cur.id
            parts.unshift(part)
            break
          }
          if (cur.className && typeof cur.className === 'string') {
            var cls = cur.className.trim().split(/\s+/).slice(0, 2).join('.')
            if (cls) {
              part += '.' + cls
            }
          }
          var parent = cur.parentElement
          if (parent) {
            var sameTag = 0
            var idx = 0
            for (var i = 0; i < parent.children.length; i++) {
              var sib = parent.children[i]
              if (sib.tagName === cur.tagName) {
                sameTag++
                if (sib === cur) {
                  idx = sameTag
                }
              }
            }
            if (sameTag > 1 && idx > 0) {
              part += ':nth-of-type(' + idx + ')'
            }
          }
          parts.unshift(part)
          cur = parent
        }
        return parts.join(' > ')
      }

      function ensureOverlay() {
        if (overlay) {
          return
        }
        overlay = document.createElement('div')
        overlay.style.cssText =
          'position:fixed;z-index:2147483646;pointer-events:none;display:none;' +
          'border:2px solid ' +
          ACCENT +
          ';background:rgba(99,102,241,0.12);border-radius:4px;' +
          'transition:top 0.05s,left 0.05s,width 0.05s,height 0.05s;'
        overlayLabel = document.createElement('div')
        overlayLabel.style.cssText =
          'position:absolute;top:-22px;left:-2px;background:' +
          ACCENT +
          ';color:#fff;' +
          'font:11px/16px sans-serif;padding:2px 6px;border-radius:3px;white-space:nowrap;max-width:400px;' +
          'overflow:hidden;text-overflow:ellipsis;'
        overlay.appendChild(overlayLabel)
        document.documentElement.appendChild(overlay)
      }

      function describe(el) {
        var s = el.tagName.toLowerCase()
        if (el.id) {
          s += '#' + el.id
        }
        if (el.className && typeof el.className === 'string') {
          var cls = el.className.trim().split(/\s+/).slice(0, 3).join('.')
          if (cls) {
            s += '.' + cls
          }
        }
        return s
      }

      function onMouseMove(e) {
        if (!pickerOn) {
          return
        }
        var el = document.elementFromPoint(e.clientX, e.clientY)
        if (!el || el === overlay || (toolbar && toolbar.contains(el))) {
          return
        }
        ensureOverlay()
        var r = el.getBoundingClientRect()
        overlay.style.display = 'block'
        overlay.style.top = r.top + 'px'
        overlay.style.left = r.left + 'px'
        overlay.style.width = r.width + 'px'
        overlay.style.height = r.height + 'px'
        overlayLabel.textContent = describe(el)
        overlay.dataset.target = cssPath(el)
      }

      function onClick(e) {
        if (!pickerOn) {
          return
        }
        if (toolbar && toolbar.contains(e.target)) {
          return
        }
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        var el = document.elementFromPoint(e.clientX, e.clientY)
        if (!el || el === overlay) {
          return
        }
        var text = (el.innerText || el.textContent || '').replace(/\s+\n/g, '\n').trim()
        if (text.length > 800) {
          text = text.slice(0, 800) + '...'
        }
        var html = el.outerHTML || ''
        if (html.length > 2000) {
          html = html.slice(0, 2000) + '...'
        }
        sendBridge('sendElement', {
          tag: el.tagName.toLowerCase(),
          id: el.id || '',
          classes:
            el.className && typeof el.className === 'string'
              ? el.className.trim().split(/\s+/).slice(0, 5)
              : [],
          selector: cssPath(el),
          text: text,
          html: html,
          url: location.href,
          title: document.title || '',
        })
        // 闪一下反馈
        ensureOverlay()
        var r = el.getBoundingClientRect()
        overlay.style.display = 'block'
        overlay.style.top = r.top + 'px'
        overlay.style.left = r.left + 'px'
        overlay.style.width = r.width + 'px'
        overlay.style.height = r.height + 'px'
        overlay.style.background = 'rgba(34,197,94,0.18)'
        overlay.style.borderColor = '#22c55e'
        setTimeout(function () {
          if (overlay) {
            overlay.style.background = 'rgba(99,102,241,0.12)'
            overlay.style.borderColor = ACCENT
          }
        }, 350)
      }

      function onKeyDown(e) {
        if (e.key === 'Escape' && pickerOn) {
          setPicker(false)
        }
      }

      function setPicker(on) {
        pickerOn = !!on
        if (pickBtn) {
          pickBtn.style.background = pickerOn ? '#22c55e' : ACCENT
          pickBtn.textContent = pickerOn ? '✓ 选取中 (Esc退出)' : '🎯 选组件'
        }
        if (pickerOn) {
          ensureOverlay()
          if (!styleEl) {
            styleEl = document.createElement('style')
            styleEl.textContent =
              '.__moe-picking, .__moe-picking * { cursor: crosshair !important; }'
            document.head.appendChild(styleEl)
          }
          document.documentElement.classList.add('__moe-picking')
        } else {
          document.documentElement.classList.remove('__moe-picking')
          if (overlay) {
            overlay.style.display = 'none'
          }
        }
      }

      function sendSelection() {
        var sel = ''
        try {
          sel = String(window.getSelection() || '')
        } catch (e) {
          sel = ''
        }
        sel = sel.trim()
        if (!sel) {
          flashBtn(selBtn, '⚠️ 请先选中文字')
          return
        }
        if (sel.length > 4000) {
          sel = sel.slice(0, 4000) + '...'
        }
        sendBridge('sendSelection', { text: sel, url: location.href, title: document.title || '' })
        flashBtn(selBtn, '✓ 已发送')
      }

      function flashBtn(btn, label) {
        if (!btn) {
          return
        }
        var old = btn.textContent
        btn.textContent = label
        setTimeout(function () {
          btn.textContent = old
        }, 900)
      }

      function buildToolbar() {
        if (toolbar || !document.body) {
          return
        }
        toolbar = document.createElement('div')
        toolbar.style.cssText =
          'position:fixed;bottom:16px;right:16px;z-index:2147483647;display:flex;gap:6px;' +
          'font:12px/1 sans-serif;'
        var btnCss =
          'padding:7px 12px;border-radius:8px;border:none;background:' +
          ACCENT +
          ';color:#fff;' +
          'cursor:pointer;font:12px/1 sans-serif;box-shadow:0 2px 10px rgba(0,0,0,0.25);'
        pickBtn = document.createElement('button')
        pickBtn.textContent = '🎯 选组件'
        pickBtn.style.cssText = btnCss
        pickBtn.onclick = function () {
          setPicker(!pickerOn)
        }
        selBtn = document.createElement('button')
        selBtn.textContent = '📝 发选中'
        selBtn.style.cssText = btnCss + 'background:#0ea5e9;'
        selBtn.onclick = sendSelection
        toolbar.appendChild(pickBtn)
        toolbar.appendChild(selBtn)
        document.body.appendChild(toolbar)
      }

      window.__moeSetPicker = setPicker

      document.addEventListener('mousemove', onMouseMove, true)
      document.addEventListener('click', onClick, true)
      document.addEventListener('keydown', onKeyDown, true)

      if (document.body) {
        buildToolbar()
      } else {
        document.addEventListener('DOMContentLoaded', buildToolbar)
      }
    } +
    ')()'
  )
}

export { buildInjectScript }
