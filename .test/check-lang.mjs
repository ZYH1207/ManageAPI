/**
 * 验证语言切换能来回切干净：切到英文再切回中文，静态文案必须复位。
 *
 * 与 check-i18n-leaks / capture-shots 共用同一套环境变量，默认对准同一个虚构实例：
 *   SHOT_APP / I18N_APP（默认 http://127.0.0.1:4400）
 *   SHOT_CDP / I18N_CDP（默认 http://127.0.0.1:9222）
 *
 * 判据（失败退出码 1）：
 *   - 快照里的选择器必须都有内容（消除空选择器导致的「看起来一致」假通过）
 *   - 切到英文后至少若干项确实变了（证明翻译真的生效）
 *   - 两轮往返切回中文后与初始快照完全一致
 */
const APP = process.env.SHOT_APP || process.env.I18N_APP || 'http://127.0.0.1:4400'
const CDP = process.env.SHOT_CDP || process.env.I18N_CDP || 'http://127.0.0.1:9222'

let failed = 0
const ok = (cond, msg) => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}`)
  }
}

const list = await (await fetch(`${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) throw new Error('没有可用的 page target')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})
await new Promise((r) => ws.addEventListener('open', r))
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++seq
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return 'EXC ' + JSON.stringify(r.result.exceptionDetails).slice(0, 200)
  return r.result?.result?.value
}

const SNAPSHOT = `(() => {
  const pick = (sel) => document.querySelector(sel)?.textContent.trim()
  return {
    brand: pick('.brand .sub'),
    nav1: pick('.nav-title'),
    help: pick('#help-modal h3'),
    contact: pick('#contact-modal h3'),
    group: pick('#group-modal h3'),
    close: pick('#help-modal .modal-head button'),
    fx: pick('.fx span'),
    badge: pick('#topbar-badges span'),
    title: pick('#page-title'),
  }
})()`

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

await ev(`localStorage.setItem('manageapi.lang','zh')`)
await send('Page.navigate', { url: `${APP}/#overview` })
await sleep(800)
await send('Page.reload', { ignoreCache: true })
await sleep(2500)

const zh1 = await ev(SNAPSHOT)
console.log('① 初始中文：', JSON.stringify(zh1))

const keys = Object.keys(zh1)
const emptyKeys = keys.filter((k) => !zh1[k] || String(zh1[k]).startsWith('EXC'))
ok(emptyKeys.length === 0, `快照选择器都有内容${emptyKeys.length ? `（空：${emptyKeys.join(',')}）` : ''}`)

/** 语言是下拉菜单：先点按钮展开，再点具体那一项 */
const pickLang = async (lang) => {
  await ev(`document.querySelector('#lang-btn').click()`)
  await sleep(250)
  await ev(`document.querySelector('[data-act="set-lang"][data-lang="${lang}"]').click()`)
  await sleep(800)
}

await pickLang('en')
const en = await ev(SNAPSHOT)
console.log('② 切到英文：', JSON.stringify(en))
const changed = keys.filter((k) => en[k] !== zh1[k])
ok(changed.length >= 3, `切到英文后文案确实改变（${changed.length}/${keys.length} 项变化）`)

await pickLang('zh')
const zh2 = await ev(SNAPSHOT)
console.log('③ 切回中文：', JSON.stringify(zh2))
ok(JSON.stringify(zh1) === JSON.stringify(zh2), '来回切换后完全一致')

// 再切一次，确认多次往返也稳
await pickLang('en')
await pickLang('zh')
const zh3 = await ev(SNAPSHOT)
ok(JSON.stringify(zh1) === JSON.stringify(zh3), '二次往返仍然一致')

if (failed === 0) console.log('✅ 语言切换检查通过')
else console.log(`❌ 语言切换检查失败 ${failed} 项`)
ws.close()
process.exit(failed === 0 ? 0 : 1)
