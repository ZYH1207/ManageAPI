/**
 * 起一个真实 Chrome 并用 CDP 驱动它。
 *
 * 为什么需要：Cloudflare Turnstile 不是「输验证码」，而是浏览器里的脚本算一个
 * 一次性 token（绑定 site key / IP / 指纹）。daemon 不是浏览器，拿不到它，所以
 * 程序化登录被 400。要过它，只能真的开一个浏览器，让 Turnstile 自己算。
 *
 * 本文件只管「启动 / 连接 / 读写页面 / 关闭」，不含业务判断（那在 browser-login.js）。
 * 安全：只用 --remote-debugging-port 绑 127.0.0.1，不往命令行里放任何账号密码。
 */

import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, chmodSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { readPs, killPid, findRunningForProfile, reapOurChrome } from './chrome-reaper.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 各平台常见 Chromium 内核浏览器路径。
 * 自动登录走 CDP，只能驱动 Chrome / Chromium / Edge / Brave 这类浏览器；Firefox / Safari 不支持。
 */
function defaultChromePaths() {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(local, 'Chromium', 'Application', 'chrome.exe'),
    ]
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ]
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/brave-browser',
  ]
}

/** 找浏览器：settings.chromePath 优先，其次环境变量，再其次常见安装位置 */
export function findChromePath(settings = {}) {
  const explicit = String((settings && settings.chromePath) || process.env.MANAGE_API_CHROME_PATH || '').trim()
  if (explicit) return existsSync(explicit) ? explicit : ''
  for (const candidate of defaultChromePaths()) if (existsSync(candidate)) return candidate
  return ''
}

/** 拿一个空闲本地端口 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 站点专用 profile 目录（0700）：复用可保留登录会话，第二次往往免登录 */
export function profileDirOf(providerId, home = process.env.MANAGE_API_HOME || join(homedir(), '.manage-api')) {
  const dir = join(home, 'browser-profiles', String(providerId || 'default'))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch { /* 文件系统不支持就算了，别因此失败 */ }
  return dir
}

/**
 * 清空某个站的浏览器 profile（默认保留会话以便下次免登录；用户主动「清除浏览器配置」才走这里）。
 * 清完立刻按 0700 重建空目录，下次启动直接可用。
 */
export function clearBrowserProfile(providerId, home) {
  const dir = profileDirOf(providerId, home)
  rmSync(dir, { recursive: true, force: true })
  return profileDirOf(providerId, home)
}

/**
 * 组装启动命令（纯函数，方便单测）。
 *
 * `hidden: true`（默认）优先用 macOS 的 `open -gjn -a <App> --args ...`：
 * -g 不切到前台、-j 隐藏启动、-n 强制新实例（否则会附到你日常那个 Chrome 上，--args 被忽略）。
 * 拿不到 App 名或不是 macOS 时，退回直接 spawn + 把窗口甩到屏幕外。
 *
 * 注意：headless 过不了 Turnstile（实测 47s 不出 token），所以只能是 headful，只是尽量不可见。
 */
export function buildLaunchPlan({ chromePath, port, profile, hidden = true, extraArgs = [], platform = process.platform } = {}) {
  const common = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--window-size=900,700',
    // 静默时甩到屏幕外；要给人看就放在屏幕中间
    hidden ? '--window-position=-2200,-2200' : '--window-position=120,120',
    ...extraArgs,
    'about:blank',
  ]
  // 一律直接 spawn Chrome 二进制。
  // 不能用 `open -a "Google Chrome" --args ...`：宿主 Chrome 已经在跑时，open 会把参数
  // 丢给它、按单实例合并，结果既没有独立 --user-data-dir 也没有调试端口（实测起出来
  // 的进程不带 --user-data-dir，自动化其实跑在用户日常 Chrome 里）。
  return { cmd: chromePath, args: common, hidden: Boolean(hidden) }
}

/**
 * 启动 Chrome（headful；默认用 open -gjn 隐藏启动，窗口甩到屏幕外）。
 * @returns {{child:import('node:child_process').ChildProcess, port:number, profile:string, hidden:boolean, close:()=>Promise<void>}}
 */
export async function launchChrome({ chromePath, profile, port, extraArgs = [], hidden = true, psImpl = readPs } = {}) {
  const exe = chromePath || findChromePath()
  if (!exe) throw new Error('没找到可用的 Chromium 内核浏览器（Chrome / Edge / Brave / Chromium）；可在 settings.chromePath 指定路径')
  // 单实例复用：这个 profile 已经有活着的实例就直接连它，别再起一个新图标
  try {
    const running = findRunningForProfile(await psImpl(), profile)
    if (running && running.port) {
      try {
        await waitForCdpPort(running.port, { timeoutMs: 1500 })
        return {
          child: null,
          port: running.port,
          profile,
          hidden: true,
          reused: true,
          close: async () => { await killPid(running.pid) },
        }
      } catch {
        // 旧实例还在、CDP 却不应答（卡死）：先清掉再新建。否则它一直占着 profile 锁，
        // 新 Chrome 起不来（只会把参数转交给旧进程），每次自动登录都白等 15 秒再报错。
        try { await killPid(running.pid) } catch { /* 清不掉就继续试新起一个 */ }
      }
    }
  } catch { /* 复用失败就正常新起一个 */ }
  // 上次被 SIGKILL 会留下 SingletonLock/Cookie/Socket，Chrome 见到就认为 profile 被占用直接退出
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { rmSync(`${profile}/${name}`, { force: true }) } catch { /* 清不掉也继续试 */ }
  }
  const debugPort = port || (await freePort())
  const plan = buildLaunchPlan({ chromePath: exe, port: debugPort, profile, hidden, extraArgs })
  const child = spawn(plan.cmd, plan.args, { stdio: 'ignore', detached: true })
  const close = async () => {
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return { child, port: debugPort, profile, hidden: plan.hidden, reused: false, pid: child.pid || null, close }
}

/**
 * 优雅关闭：先让 Chrome 自己退（Browser.close），等最多 killAfterMs，仍不退才 SIGKILL。
 *
 * 为什么不能直接 kill -9：localStorage 是异步落盘的，硬杀会把刚登录写进去的令牌一起丢掉
 * （实测：用户在窗口里登录成功，但我们读不到令牌）。
 */
export async function closeChromeGracefully({ cdp, child, killAfterMs = 5000 } = {}) {
  try { await cdp?.send('Browser.close', {}, { timeoutMs: 2000 }) } catch { /* 连接可能已断 */ }
  const deadline = Date.now() + killAfterMs
  while (child && Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (child && child.exitCode === null) {
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }
  }
  await new Promise((resolve) => setTimeout(resolve, 200))
  return { graceful: !(child && child.exitCode === null) }
}

/** 等 CDP 端口就绪（最多 timeoutMs） */
export async function waitForCdpPort(port, { timeoutMs = 15000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) return await res.json()
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error('Chrome 调试端口没有就绪（可能启动失败或被安全软件拦截）')
}

/** 取第一个 page target 的 WebSocket 地址 */
export async function pageTarget(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = (list || []).find((t) => t.type === 'page')
  if (!page || !page.webSocketDebuggerUrl) throw new Error('Chrome 里找不到可用的页面目标')
  return page.webSocketDebuggerUrl
}

/** 极简 CDP 客户端：只做我们需要的几件事，带超时，绝不无限等待 */
export class Cdp {
  constructor(ws, { defaultTimeoutMs = 15000 } = {}) {
    this.ws = ws
    this.defaultTimeoutMs = defaultTimeoutMs
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    ws.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      if (!msg.id || !this.pending.has(msg.id)) return
      const entry = this.pending.get(msg.id)
      clearTimeout(entry.timer)
      this.pending.delete(msg.id)
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 调用失败'))
      else entry.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this.closed = true
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('Chrome 连接已断开'))
      }
      this.pending.clear()
    })
  }

  static async connect(url, options = {}) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 Chrome 调试端口超时')), options.timeoutMs || 10000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 Chrome 调试端口失败')) })
    })
    const cdp = new Cdp(ws, options)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    return cdp
  }

  send(method, params = {}, { timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new Error('Chrome 连接已断开'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} 超时`))
      }, timeoutMs || this.defaultTimeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try { this.ws.send(JSON.stringify({ id, method, params })) } catch (error) { reject(error) }
    })
  }

  async navigate(url, { timeoutMs = 20000 } = {}) {
    await this.send('Page.navigate', { url }, { timeoutMs })
    return this.evaluateResult('document.readyState')
  }

  /** 求值并只要结果值；页面抛错时返回 null（探测用，不中断流程） */
  async evaluate(expression, { timeoutMs } = {}) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, { timeoutMs })
    if (result && result.exceptionDetails) return null
    return result && result.result ? result.result.value : null
  }

  evaluateResult(expression) {
    return this.evaluate(expression).then((value) => value)
  }

  /** 在页面坐标点一下（真实鼠标事件，Turnstile 的勾选框只认这个） */
  async click(x, y, { timeoutMs = 5000 } = {}) {
    const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, buttons: 1 }
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y }, { timeoutMs })
    await this.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' }, { timeoutMs })
    await this.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }, { timeoutMs })
    return true
  }

  /**
   * 把窗口搬到屏幕中间并置前（只在「需要人动手」时调用；平时窗口在屏幕外）。
   * @returns {Promise<boolean>} 有没有成功挪窗
   */
  /**
   * 把窗口挪到屏幕外，做完就「看不见它在干活」。
   *
   * 实测：`--window-position=-2200,-2200` 在 macOS 上会被 Chrome 夹回来（启动后读到的 bounds 是 0,0，
   * 等于每次自动登录都在屏幕左上角摆一个 900x700 的窗口）；用 CDP 再设一次能推到 -860（只剩一条缝），
   * 已经足够不可见，且随时能用 revealWindow 原样挪回来。
   */
  async parkWindow({ left = -2200, top = -2200 } = {}) {
    try {
      const win = await this.send('Browser.getWindowForTarget', {}, { timeoutMs: 5000 })
      const windowId = win && win.windowId
      if (!windowId) return false
      await this.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'normal', left, top },
      }, { timeoutMs: 5000 })
      return true
    } catch {
      return false
    }
  }

  async revealWindow({ left = 120, top = 120, width = 980, height = 760, pid = null } = {}) {
    try {
      const win = await this.send('Browser.getWindowForTarget', {}, { timeoutMs: 5000 })
      const windowId = win && win.windowId
      if (windowId) {
        await this.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'normal', left, top, width, height },
        }, { timeoutMs: 5000 })
      }
      await this.send('Page.bringToFront', {}, { timeoutMs: 5000 })
      // macOS：按 **这个实例的 pid** 解隐藏（open -a 会去激活用户日常那个 Chrome，等于没弹）
      if (process.platform === 'darwin' && pid) {
        const script = `tell application "System Events" to set visible of (first process whose unix id is ${Number(pid)}) to true`
        try {
          await new Promise((resolve) => {
            execFile('osascript', ['-e', script], { timeout: 4000 }, () => resolve())
          })
        } catch { /* 解隐藏失败不致命 */ }
      }
      return { ok: true, pid: Number(pid) || null }
    } catch {
      return false
    }
  }

  /** 轮询直到 fn 返回真值；超时抛错，绝不无限等 */
  async waitFor(fn, { timeoutMs = 30000, intervalMs = 500, label = '等待条件' } = {}) {
    const deadline = Date.now() + timeoutMs
    let last = null
    while (Date.now() < deadline) {
      if (this.closed) throw new Error('Chrome 连接已断开')
      last = await fn()
      if (last) return last
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
    throw new Error(`${label}超时（${Math.round(timeoutMs / 1000)} 秒）`)
  }

  close() {
    try { this.ws.close() } catch { /* 已断开 */ }
  }
}
