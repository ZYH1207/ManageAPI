/**
 * 桌面通知：在弹浏览器窗口前告诉用户「即将进行浏览器验证」，避免后台自动续期
 * 突然弹出 Chrome 时用户不知道发生了什么。
 *
 * 失败一律静默（记一条 warn 日志），绝不阻塞登录/续期主流程。
 */
import { execFile } from 'node:child_process'

function appleScriptString(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')
}

export function desktopNotify({
  title = '',
  body = '',
  timeoutMs = 4000,
  platform = process.platform,
  run = execFile,
  logger = null,
} = {}) {
  return new Promise((resolve) => {
    const done = (error) => {
      if (error) {
        try { logger?.warn?.(`[桌面通知] 发送失败：${error.message || error}`) } catch { /* ignore */ }
      }
      resolve(!error)
    }
    try {
      if (platform === 'darwin') {
        const script = `display notification "${appleScriptString(body)}" with title "${appleScriptString(title)}"`
        run('osascript', ['-e', script], { timeout: timeoutMs }, done)
        return
      }
      if (platform === 'linux') {
        run('notify-send', [String(title ?? ''), String(body ?? '')], { timeout: timeoutMs }, done)
        return
      }
      resolve(false)
    } catch (error) {
      done(error)
    }
  })
}
