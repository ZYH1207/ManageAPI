/**
 * ManageAPI 官网交互：主题切换、界面 Tab、复制按钮。
 * 没有依赖，也没有构建步骤——改完刷新浏览器即可。
 */
(function () {
  'use strict'

  var root = document.documentElement
  var THEME_KEY = 'mapi-site-theme'
  var themeBtn = document.getElementById('theme-toggle')
  var isEN = (root.lang || '').toLowerCase().indexOf('en') === 0
  var STR = isEN
    ? { toDark: 'Switch to dark mode', toLight: 'Switch to light mode', copyFailed: 'Copy failed' }
    : { toDark: '切换到深色模式', toLight: '切换到浅色模式', copyFailed: '复制失败' }

  function applyTheme(theme) {
    root.dataset.theme = theme
    try { localStorage.setItem(THEME_KEY, theme) } catch (e) {}
    if (themeBtn) {
      var label = theme === 'dark' ? STR.toLight : STR.toDark
      themeBtn.setAttribute('aria-label', label)
      themeBtn.title = label
    }
    syncShotSources(theme)
  }

  /**
   * 截图跟主题走：浅色模式用浅色图，深色模式用深色图。
   * 每张图用 data-src-light / data-src-dark 声明两套地址。
   */
  function syncShotSources(theme) {
    var imgs = document.querySelectorAll('img[data-src-light][data-src-dark]')
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i]
      var next = theme === 'dark' ? img.dataset.srcDark : img.dataset.srcLight
      if (next && img.getAttribute('src') !== next) img.setAttribute('src', next)
    }
  }

  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark')
    })
  }

  // 没手动选过主题时，跟随系统变化
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)')
    var onChange = function (e) {
      var saved = null
      try { saved = localStorage.getItem(THEME_KEY) } catch (err) {}
      if (!saved) applyTheme(e.matches ? 'dark' : 'light')
    }
    if (mq.addEventListener) mq.addEventListener('change', onChange)
    else if (mq.addListener) mq.addListener(onChange)
  }

  applyTheme(root.dataset.theme === 'dark' ? 'dark' : 'light')

  /* ------------------------------------------------------------ 界面 Tab */
  var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'))
  var panels = Array.prototype.slice.call(document.querySelectorAll('[role="tabpanel"]'))

  function selectTab(tab) {
    tabs.forEach(function (t) {
      var on = t === tab
      t.setAttribute('aria-selected', on ? 'true' : 'false')
      t.tabIndex = on ? 0 : -1
    })
    panels.forEach(function (p) {
      p.hidden = p.id !== tab.getAttribute('aria-controls')
    })
  }

  tabs.forEach(function (tab, i) {
    tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1
    tab.addEventListener('click', function () { selectTab(tab) })
    tab.addEventListener('keydown', function (e) {
      var step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
      if (!step) return
      e.preventDefault()
      var next = tabs[(i + step + tabs.length) % tabs.length]
      selectTab(next)
      next.focus()
    })
  })

  /* ------------------------------------------------------------ 复制按钮 */
  function flash(btn, text) {
    var original = btn.dataset.originalLabel || btn.textContent
    btn.dataset.originalLabel = original
    btn.textContent = text
    btn.classList.add('is-done')
    clearTimeout(btn._t)
    btn._t = setTimeout(function () {
      btn.textContent = original
      btn.classList.remove('is-done')
    }, 1600)
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text)
    }
    // 本地双击打开（file://）时 clipboard API 不可用，退回 textarea 方案
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      try {
        document.execCommand('copy') ? resolve() : reject()
      } catch (err) {
        reject(err)
      } finally {
        document.body.removeChild(ta)
      }
    })
  }

  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      copyText(btn.dataset.copy).then(
        function () { flash(btn, btn.dataset.copied || (isEN ? 'Copied' : '已复制')) },
        function () { flash(btn, STR.copyFailed) }
      )
    })
  })

  /* ------------------------------------------------------------ GitHub 数据 */
  // 页面里写的是快照值；能联网时换成实时数字，失败就保持快照，不阻塞渲染。
  var starsEl = document.getElementById('gh-stars')
  var issuesEl = document.getElementById('gh-issues')
  if (starsEl && window.fetch && window.AbortController) {
    var ctrl = new AbortController()
    var timer = setTimeout(function () { ctrl.abort() }, 4000)
    fetch('https://api.github.com/repos/ZYH1207/ManageAPI', { signal: ctrl.signal })
      .then(function (res) { return res.ok ? res.json() : null })
      .then(function (data) {
        if (!data) return
        if (typeof data.stargazers_count === 'number') starsEl.textContent = data.stargazers_count
        if (typeof data.open_issues_count === 'number' && issuesEl) issuesEl.textContent = data.open_issues_count
      })
      .catch(function () {})
      .then(function () { clearTimeout(timer) })
  }
})()
