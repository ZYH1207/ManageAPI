/**
 * 英文界面漏翻检查：切换成英文后逐页扫文本节点，把还带汉字的可见文案列出来。
 *
 * 词典以中文原文为 key（见 web/i18n.js），所以「漏翻」表现为页面上残留中文整句或片段。
 * 展示数据（.test/seed-showcase.mjs）里的站点名、分组名本来就是中文，属于用户数据，
 * 命中 IGNORE 里的白名单后不报。
 *
 * 用法（需要先起 showcase 数据 + daemon + headless chrome）：
 *   MANAGE_API_HOME=/tmp/showcase node .test/seed-showcase.mjs
 *   MANAGE_API_HOME=/tmp/showcase node daemon/index.js --port 4400
 *   chrome --headless=new --remote-debugging-port=9222 about:blank &
 *   node .test/check-i18n-leaks.mjs
 *
 * 环境变量：I18N_APP（默认 http://127.0.0.1:4400）、I18N_CDP（默认 9222）。
 * 退出码：有漏翻时为 1。
 */

const APP = process.env.I18N_APP || process.env.SHOT_APP || 'http://127.0.0.1:4400'
const CDP = process.env.I18N_CDP || process.env.SHOT_CDP || 'http://127.0.0.1:9222'

// 用户数据与站点侧数据：虚构站点/分组名（短名字，命中即可跳过）
const IGNORE = [
  '云雀', '星链', '极光', '苍穹',
  '特价池', '默认分组', 'Pro 号池', '企业通道', '生图专用', 'Claude 专用',
]

// 数据原文（站点公告正文、内置平台的中文说明、基准价来源标签）：
// 这些是数据而不是界面文案，界面上照原样显示，不该被翻译，所以不算漏翻
const DATA = [
  '参考价',
  '暂无自动连接', '每日签到领', 'WorkBuddy 国内版',
  '魔搭社区', '魔',
  '官方输入价从', 'Pro 号池 rate down', '上游成本下降', '之前的上游限流',
  '周六凌晨机房维护', '本周六 02:00',
]

const list = await (await fetch(`${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) throw new Error('没有可用的 page target')

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()

ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
})
await new Promise((resolve) => ws.addEventListener('open', resolve))

const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++seq
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text)
  return r.result?.result?.value
}

await send('Page.enable')
await send('Runtime.enable')

async function goto(hash) {
  await send('Page.navigate', { url: `${APP}/${hash}` })
  await sleep(1400)
  await send('Page.reload', { ignoreCache: true })
  await sleep(1600)
}

await goto('#overview')
await evalJs(`localStorage.setItem('manageapi.lang', 'en')`)

// 收集一页里所有含汉字、且不属于用户数据的文本节点
const SCAN = `(() => {
  const ignore = ${JSON.stringify(IGNORE)}
  const data = ${JSON.stringify(DATA)}
  const out = new Set()
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let node
  while ((node = walker.nextNode())) {
    const text = (node.nodeValue || '').replace(/\\s+/g, ' ').trim()
    if (!/\\p{Script=Han}/u.test(text)) continue
    const el = node.parentElement
    if (!el) continue
    // 隐藏的弹窗、未展开的面板里的文案不算漏翻（计算样式对 display:none 的后代仍返回自身的 display）
    if (!el.getClientRects().length) continue
    if (data.some((word) => text.includes(word))) continue
    if (ignore.some((word) => text.includes(word)) && text.length < 24) continue
    out.add(text)
  }
  return [...out]
})()`

const pages = [
  ['overview', '#overview'],
  ['monitor', '#monitor'],
  ['free', '#free'],
  ['free-platform', '#free/platform'],
  ['free-relay', '#free/relay'],
  ['pricing', '#pricing'],
  ['decision', '#decision'],
  ['probes', '#probes'],
  ['gateway', '#gateway'],
  ['usage', '#usage'],
  ['benchmark', '#benchmark'],
]

let total = 0
for (const [name, hash] of pages) {
  await goto(hash)
  const leaks = await evalJs(SCAN)
  if (leaks.length) {
    console.log(`\n${name}: ${leaks.length} 处`)
    for (const line of leaks) console.log(`  · ${line}`)
    total += leaks.length
  } else {
    console.log(`${name}: ok`)
  }
}

console.log(`\n合计 ${total} 处漏翻`)
ws.close()
process.exit(total ? 1 : 0)
