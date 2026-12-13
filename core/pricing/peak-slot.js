/**
 * 峰谷时段：现在算不算「谷时」。
 *
 * 为什么必须有一个真源：官方给模型定的是「峰价 / 谷价」两套价，中转站也照着标两套。
 * 如果选站只认峰价，那谷时段实际能便宜一半这件事就白扔了；反过来，把谷价当成全天价
 * 又会在峰时低估成本。所以「现在是哪一段」必须由一个地方算出来，价格、排序、界面
 * 都读同一份——三处各算一次，迟早互相打架。
 *
 * 口径（2026-12-12 定）：
 *   · 峰段：**工作日**（周一至周五）09:00–12:00、14:00–18:00
 *   · 其余时间（含周末全天、午休、夜间）走谷价
 *
 * 时区用**本机时区**：这个项目是本地工具，用户就在这台机器上用，本机时间就是他要的时间。
 * 不要改成 UTC 或写死 +08:00——用户换台电脑就会错一小时。
 *
 * 这套窗口可以在 settings.peakWindows 里覆盖，格式 [[起, 止], ...]（24 小时制整点）。
 */

/** 默认峰段窗口：工作日 9–12、14–18 */
export const DEFAULT_PEAK_WINDOWS = [
  [9, 12],
  [14, 18],
]

/** 读设置里的窗口；格式不对就用默认（宁可回到已知口径，也不要半途变成「全天峰价」） */
export function peakWindowsOf(settings = {}) {
  const raw = settings?.peakWindows
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_PEAK_WINDOWS
  const clean = raw
    .map((pair) => (Array.isArray(pair) ? pair.map(Number) : null))
    .filter((pair) => pair && pair.length === 2 && pair.every((n) => Number.isFinite(n) && n >= 0 && n <= 24))
    .map(([from, to]) => [from, to])
    .filter(([from, to]) => to > from)
  return clean.length ? clean : DEFAULT_PEAK_WINDOWS
}

const pad = (n) => String(n).padStart(2, '0')

/**
 * 当前时段。
 *
 * @param {Date} now
 * @param {{peakWindows?:Array<[number,number]>}} [settings]
 * @returns {{slot:'peak'|'offpeak', label:string, windows:Array<[number,number]>, hour:number, weekday:number}}
 */
export function slotAt(now = new Date(), settings = {}) {
  const windows = peakWindowsOf(settings)
  const weekday = now.getDay() // 0 = 周日
  const hour = now.getHours() + now.getMinutes() / 60
  const isWeekend = weekday === 0 || weekday === 6
  const inWindow = !isWeekend && windows.some(([from, to]) => hour >= from && hour < to)
  const slot = inWindow ? 'peak' : 'offpeak'
  return {
    slot,
    label: slot === 'peak' ? '峰' : '谷',
    windows,
    hour: now.getHours(),
    weekday,
    clock: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
  }
}

/** 给界面用的紧凑描述：当前时段 + 窗口，例：「谷 · 工作日 09–12 / 14–18 为峰」 */
export function slotText(info) {
  const w = (info?.windows || DEFAULT_PEAK_WINDOWS).map(([a, b]) => `${pad(a)}–${pad(b)}`).join(' / ')
  return `${info?.label || '谷'} · 工作日 ${w} 为峰`
}
