/**
 * 比价页 v2 真机截图脚本（headless Chrome + CDP）。
 * 三张：默认视图 / 价格格点开 / 保存后行序不变。
 */
import { writeFile } from 'node:fs/promises'

const PORT = process.env.SHOT_CDP_PORT || 9333
const URL = process.env.SHOT_URL || 'http://127.0.0.1:4670/'

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) throw new Error('没有可用的 page target')

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
})
await new Promise((resolve) => ws.addEventListener('open', resolve))

const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++seq
  pending.set(id, resolve)
  ws.send(JSON.stringify({ id, method, params }))
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300))
  return r.result?.result?.value
}
const shot = async (file) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  await writeFile(file, Buffer.from(r.result.data, 'base64'))
  console.log(`  截图 ${file}`)
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.navigate', { url: URL })
await sleep(3000)
// 切到「数据比价」
const switched = await evalJs(`(() => {
  const nodes = [...document.querySelectorAll('[data-tab], [data-act="tab"], nav button, .tab')]
  const hit = nodes.find((n) => /priceboard|数据比价/.test(n.dataset.tab || '') || /数据比价/.test(n.textContent || ''))
  if (hit) { hit.click(); return true }
  return false
})()`)
await sleep(3000)
// 等数据回来（103 个模型要算一会儿）
for (let i = 0; i < 30; i += 1) {
  const n = await evalJs("document.querySelectorAll('#view-priceboard .pb-row').length")
  if (n > 0) { console.log(`  行数就绪: ${n}（第 ${i} 次轮询）`); break }
  await sleep(500)
}
console.log('  切页:', switched)

const info = await evalJs(`(() => ({
  rows: document.querySelectorAll('#view-priceboard .pb-row').length,
  badges: document.querySelectorAll('#view-priceboard .pb-best-badge').length,
  unpriced: document.querySelectorAll('#view-priceboard .pb-unpriced').length,
  viewVisible: Boolean(document.querySelector('#view-priceboard')?.offsetParent),
}))()`)
console.log('  页面状态', JSON.stringify(info))
await shot('/tmp/priceboard-1.png')

const opened = await evalJs(`(() => {
  const row = document.querySelector('#view-priceboard .pb-row')
  if (!row) return { ok: false }
  row.querySelector('.pb-row-head')?.click()
  return { ok: true, model: row.dataset.model }
})()`)
await sleep(1200)
// 展开后线路表才出现；没出现就再点一次（首次点击可能被前一次重绘打断）
let linesReady = await evalJs("document.querySelectorAll('#view-priceboard .pb-row.open .pb-lines').length")
if (!linesReady) {
  await evalJs("document.querySelector('#view-priceboard .pb-row .pb-row-head')?.click()")
  await sleep(1200)
  linesReady = await evalJs("document.querySelectorAll('#view-priceboard .pb-row.open .pb-lines').length")
}
console.log('  线路表已展开:', linesReady)
const edited = await evalJs(`(() => {
  const btn = document.querySelector('#view-priceboard .pb-price-slot[data-field="inPrice"]')
  if (!btn) return { ok: false, cells: document.querySelectorAll('#view-priceboard .pb-price-slot').length }
  btn.click()
  const input = document.querySelector('#view-priceboard .pb-price-input')
  return { ok: Boolean(input), value: input?.value || null, focused: document.activeElement === input }
})()`)
await sleep(400)
console.log('  展开+点开价格格', JSON.stringify(opened), JSON.stringify(edited))
await shot('/tmp/priceboard-2.png')

const before = await evalJs(`[...document.querySelectorAll('#view-priceboard .pb-row')].map(r => r.dataset.model)`)
const saved = await evalJs(`(async () => {
  const input = document.querySelector('#view-priceboard .pb-price-input')
  if (!input) return { ok: false, reason: 'no-input' }
  input.value = '0.123'
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await new Promise(r => setTimeout(r, 3000))
  return {
    ok: true,
    order: [...document.querySelectorAll('#view-priceboard .pb-row')].map(r => r.dataset.model),
    activeTag: document.activeElement?.tagName || null,
    activeField: document.activeElement?.dataset?.field || null,
    rankDelta: document.querySelectorAll('#view-priceboard .pb-rank-delta').length,
    reorderVisible: Boolean(document.querySelector('[data-act="reorder-price-board"]')),
  }
})()`)
console.log('  保存后', JSON.stringify(saved))
const same = JSON.stringify(before) === JSON.stringify(saved.order || [])
console.log(`  行序是否一致: ${same}`)
await shot('/tmp/priceboard-3.png')

ws.close()
process.exit(same ? 0 : 1)
