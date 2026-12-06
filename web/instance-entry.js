/** Make formal and preview instances visible without persisting machine addresses. */
export async function initInstanceEntry() {
  const response = await fetch('/api/instance', { cache: 'no-store' })
  if (!response.ok) return
  const info = await response.json()
  const domain = location.hostname === 'manage-api.localhost' && !location.port
  const formal = domain && info.mode === 'formal'
  const label = formal ? '正式版本' : info.mode === 'preview' ? '开发预览 · 独立数据' : '正式实例 · 端口直连'
  const badge = document.createElement('span')
  badge.className = `badge ${formal ? 'ok' : 'warn'}`
  badge.id = 'instance-entry'
  badge.textContent = `${label} · v${info.version}`
  // 版本区别的说明不再单占一块：鼠标移到这个版本号上就能看到（用户嫌那块太啰嗦）
  const explain = formal
    ? '此域名始终连接这台电脑的正式实例。客户端使用 http://manage-api.localhost/v1；开发预览使用独立端口和数据。'
    : info.mode === 'preview'
      ? '独立的验收实例：这里改的模型、Key 和路由不会同步到正式版本；不要把预览地址填进日常客户端。'
      : '正式实例的端口入口。安装固定域名入口后，日常用 http://manage-api.localhost/，网关用 /v1。'
  badge.title = `${explain}\n${location.origin} · ${info.build}`
  document.querySelector('.topbar-left')?.append(badge)

  // A formal page that is revisited after a release loads the current module graph.
  // Never reload while a user is editing a field or modal.
  if (!formal) return
  const loadedBuild = document.querySelector('meta[name="manageapi-build"]')?.content
  let checking = false
  async function checkRelease() {
    if (checking || document.hidden) return
    if (document.querySelector('.modal:not([hidden])') || document.activeElement?.matches('input,textarea,select,[contenteditable="true"]')) return
    checking = true
    try {
      const r = await fetch('/api/instance', { cache: 'no-store' })
      if (!r.ok) return
      const current = await r.json()
      if (current.mode === 'formal' && loadedBuild && current.build !== loadedBuild) location.reload()
    } catch { /* A short restart does not replace a working page with an error. */ }
    finally { checking = false }
  }
  window.addEventListener('focus', checkRelease)
  document.addEventListener('visibilitychange', checkRelease)
  setInterval(checkRelease, 15000)
}
