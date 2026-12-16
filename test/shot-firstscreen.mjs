/**
 * 比价页 v2 首屏/底部取证（headless Chrome + CDP，1760×900）。
 *
 * 产出：
 *   /tmp/pb-v2-firstscreen.png  第一屏（必须能见到可比模型 + 最便宜徽章 + 价差，看不到未定价清单）
 *   /tmp/pb-v2-bottom.png       页面底部（未定价块在，且默认折叠）
 */
import { writeFile } from 'node:fs/promises'

const PORT = process.env.SHOT_CDP_PORT || 9334
const URL = process.env.SHOT_URL || 'http://127.0.0.1:4670/#priceboard'

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } })
await new Promise((r) => ws.addEventListener('open', r))
const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) })
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200))
  return r.result?.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shot = async (file) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  await writeFile(file, Buffer.from(r.result.data, 'base64'))
  console.log(`  截图 ${file}`)
}

await send('Page.enable')
await send('Runtime.enable')
// 加 cache-buster：预览实例每次重启换代码，浏览器会缓存旧 app.js（这次就吃了这个亏）。
// 注意 query 必须插在 hash 之前，否则 '#priceboard?v=…' 会被当成一个陌生的 hash。
const busted = (() => {
  const [beforeHash, hash] = URL.split('#')
  const sep = beforeHash.includes('?') ? '&' : '?'
  return `${beforeHash}${sep}v=${Date.now()}${hash ? `#${hash}` : ''}`
})()
await send('Page.navigate', { url: busted })
await sleep(3000)
for (let i = 0; i < 40; i += 1) {
  if (await evalJs("document.querySelectorAll('#view-priceboard .pb-row').length")) break
  await sleep(500)
}
// 滚到顶，保证是第一屏
await evalJs('window.scrollTo(0, 0)')
await sleep(400)

const first = await evalJs(`(() => {
  const vp = window.innerHeight
  const rows = [...document.querySelectorAll('#view-priceboard .pb-row')]
  const visibleRows = rows.filter(r => { const b = r.getBoundingClientRect(); return b.top < vp && b.bottom > 0 })
  const badges = [...document.querySelectorAll('#view-priceboard .pb-best-badge')].filter(b => b.getBoundingClientRect().top < vp)
  const leads = [...document.querySelectorAll('#view-priceboard .pb-lead-cell .pb-lead')].filter(b => b.getBoundingClientRect().top < vp)
  const unpriced = document.querySelector('#view-priceboard .pb-unpriced')
  const unpricedVisible = unpriced ? (unpriced.getBoundingClientRect().top < vp) : false
  return {
    viewport: vp,
    rowsInFirstScreen: visibleRows.length,
    badgesInFirstScreen: badges.length,
    leadsInFirstScreen: leads.length,
    sampleLead: leads[0]?.textContent?.trim() || null,
    unpricedVisible,
    unpricedInDom: Boolean(unpriced),
  }
})()`)
console.log('  第一屏:', JSON.stringify(first))
await shot('/tmp/pb-v2-firstscreen.png')

// 底部：这个页面是内层容器滚动（body 不滚），要找到真正可滚的那个容器再滚到底
const scrolled = await evalJs(`(() => {
  const candidates = [...document.querySelectorAll('body *')].filter((el) => {
    const style = getComputedStyle(el)
    return el.scrollHeight > el.clientHeight + 200 && /auto|scroll/.test(style.overflowY)
  })
  const target = candidates.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
  if (!target) { window.scrollTo(0, document.body.scrollHeight); return 'window' }
  target.scrollTop = target.scrollHeight
  return target.className || target.tagName
})()`)
await sleep(700)
console.log('  滚动容器:', scrolled)
const bottom = await evalJs(`(() => {
  const details = document.querySelector('#view-priceboard [data-pb-unpriced]')
  const vendors = document.querySelector('#view-priceboard .pb-vendors')
  return {
    hasDetails: Boolean(details),
    open: details ? details.hasAttribute('open') : null,
    summary: details?.querySelector('summary')?.textContent?.trim().slice(0, 60) || null,
    afterVendors: Boolean(details && vendors && (vendors.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING)),
    reasonCount: (document.querySelector('#view-priceboard')?.innerText.match(/站点没给价/g) || []).length,
  }
})()`)
console.log('  底部:', JSON.stringify(bottom))
await shot('/tmp/pb-v2-bottom.png')

ws.close()
const pass = first.rowsInFirstScreen >= 8 && first.badgesInFirstScreen >= 1 && first.leadsInFirstScreen >= 1 && !first.unpricedVisible
  && bottom.hasDetails && bottom.open === false && bottom.afterVendors && bottom.reasonCount <= 1
process.exit(pass ? 0 : 1)
