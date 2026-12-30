// 新版 new-api 站内访问令牌：权限体检 + 令牌策略口径。
import assert from 'node:assert/strict'
import { probeAccessToken } from '../core/providers.js'
import { tokenPolicyOf, publicProvider } from '../core/inventory.js'

const originalFetch = globalThis.fetch
const jsonResponse = (body, status = 200) => {
  const headers = new Headers({ 'content-type': 'application/json' })
  return new Response(JSON.stringify(body), { status, headers })
}
const notFound = () => jsonResponse({ success: false, message: 'not found' }, 404)

const stubFetch = (handler) => {
  globalThis.fetch = async (url, init = {}) => handler(String(url), init)
}

try {
  // 1) 权限齐全：self + tokenList + reveal
  stubFetch((url) => {
    if (url.endsWith('/api/user/self')) {
      return jsonResponse({ success: true, data: { id: 100, quota: 1000000 } })
    }
    if (url.includes('/api/token/?p=0&size=1')) {
      return jsonResponse({ success: true, data: { items: [{ id: 441, name: 'ds官key', key: 'ENw***Q9x' }] } })
    }
    if (url.includes('/api/token/441/key')) {
      return jsonResponse({ success: true, data: { key: 'ENwABCDEFGH1234567890' } })
    }
    return notFound()
  })
  const ok = await probeAccessToken({ baseUrl: 'https://example.test/v1', adminToken: 'pat' })
  assert.equal(ok.ok, true)
  assert.equal(ok.self, true)
  assert.equal(ok.tokenList, true)
  assert.equal(ok.reveal, true)
  assert.equal(ok.userId, '100')
  assert.equal(ok.balanceUsd, 2)

  // 2) 缺「查看完整密钥」权限：reveal=false，提示明确
  stubFetch((url) => {
    if (url.endsWith('/api/user/self')) return jsonResponse({ success: true, data: { id: 100, quota: 0 } })
    if (url.includes('/api/token/?p=0&size=1')) {
      return jsonResponse({ success: true, data: { items: [{ id: 441, name: 'ds官key', key: 'ENw***Q9x' }] } })
    }
    if (url.includes('/api/token/441/key')) {
      return jsonResponse({ success: false, message: 'Unauthorized, insufficient privileges' }, 403)
    }
    return notFound()
  })
  const noReveal = await probeAccessToken({ baseUrl: 'https://example.test/v1', adminToken: 'pat' })
  assert.equal(noReveal.ok, false)
  assert.equal(noReveal.reveal, false)
  assert.match(noReveal.message, /查看完整密钥/)

  // 3) 缺「API 密钥-查看」权限
  stubFetch((url) => {
    if (url.endsWith('/api/user/self')) return jsonResponse({ success: true, data: { id: 100, quota: 0 } })
    if (url.includes('/api/token')) return jsonResponse({ success: false, message: 'forbidden' }, 403)
    return notFound()
  })
  const noList = await probeAccessToken({ baseUrl: 'https://example.test/v1', adminToken: 'pat' })
  assert.equal(noList.ok, false)
  assert.equal(noList.self, true)
  assert.equal(noList.tokenList, false)
  assert.match(noList.message, /API 密钥-查看/)

  // 4) 令牌无效 / 过期
  stubFetch((url) => {
    if (url.endsWith('/api/user/self')) return jsonResponse({ success: false, message: 'unauthorized' }, 401)
    return notFound()
  })
  const invalid = await probeAccessToken({ baseUrl: 'https://example.test/v1', adminToken: 'bad' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.self, false)
  assert.match(invalid.message, /无效或已过期/)

  // 5) 站点还没有 API 密钥：reveal=null，仍算通过
  stubFetch((url) => {
    if (url.endsWith('/api/user/self')) return jsonResponse({ success: true, data: { id: 100, quota: 0 } })
    if (url.includes('/api/token/?p=0&size=1')) return jsonResponse({ success: true, data: { items: [] } })
    return notFound()
  })
  const empty = await probeAccessToken({ baseUrl: 'https://example.test/v1', adminToken: 'pat' })
  assert.equal(empty.ok, true)
  assert.equal(empty.reveal, null)
} finally {
  globalThis.fetch = originalFetch
}

// 令牌策略口径
assert.equal(tokenPolicyOf({ kind: 'new-api', adminToken: 'x', adminTokenSource: 'manual' }), 'access-token')
assert.equal(tokenPolicyOf({ kind: 'sub2api', adminToken: 'x', adminTokenSource: 'manual' }), 'manual')
assert.equal(tokenPolicyOf({ kind: 'new-api', adminToken: null }), 'none')
assert.equal(
  tokenPolicyOf({ kind: 'sub2api', adminToken: 'x', adminTokenSource: 'login', refreshTokenEnc: 'r' }),
  'auto-renew',
)

// publicProvider：access-token 不显示「未开启自动续期」，longTerm 给无需续期
const pub = publicProvider({
  id: 'p1',
  name: '幻沙',
  kind: 'new-api',
  adminToken: 'enc',
  adminTokenSource: 'manual',
  adminTokenTail: 'abc',
  updatedAt: new Date().toISOString(),
})
assert.equal(pub.tokenPolicy, 'access-token')
assert.equal(pub.longTerm.tier4, 'silent')
assert.equal(pub.longTerm.reason4, '站内访问令牌，无需续期')
assert.equal(pub.longTerm.rootCause, null)
assert.equal(pub.renewable, null)

console.log('✓ 站内访问令牌体检 + 令牌策略 全部通过')
