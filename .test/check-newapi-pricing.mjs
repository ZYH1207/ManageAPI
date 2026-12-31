// 新版 new-api（v1.0.0-rc.53+）价目表适配 + Cookie 刷新。
import assert from 'node:assert/strict'
import {
  summarizeBillingExpr,
  buildNewApiPricing,
  isNewApiPricingPayload,
} from '../core/newapi-pricing.js'
import { fetchProviderPricing, fetchRatioTable, refreshProviderToken, matchTokenBySecret, fetchTokenList } from '../core/providers.js'
import { applySitePricing } from '../core/inventory.js'

// ---------------------------------------------------------------- 表达式解析

const gemini = summarizeBillingExpr('tier("standard", p * 1.5 + cr * 0.15 + ai * 1.5 + c * 9)')
assert.equal(gemini.ok, true)
assert.equal(gemini.billingMode, 'token')
assert.equal(gemini.unitPrices.input, 1.5)
assert.equal(gemini.unitPrices.output, 9)
assert.equal(gemini.unitPrices.cacheRead, 0.15)
assert.equal(gemini.unitPrices.cacheWrite, null)

// 长度分档：取短上下文首档
const lengthExpr = summarizeBillingExpr(
  'len <= 272000 ? tier("0_272k", p * 2 + cr * 0.1 + cc * 2.5 + c * 10) : tier("272k_plus", p * 4 + cr * 0.2 + cc * 5 + c * 15)',
)
assert.equal(lengthExpr.ok, true)
assert.equal(lengthExpr.unitPrices.input, 2)
assert.equal(lengthExpr.unitPrices.output, 10)
assert.equal(lengthExpr.unitPrices.cacheWrite, 2.5)
assert.equal(lengthExpr.peakWindows, null)

// 时间分档：低价档为基础价 + peakWindows
const timeExpr = summarizeBillingExpr(
  'weekday("UTC") >= 1 && weekday("UTC") <= 5 && ((hour("UTC") >= 1 && hour("UTC") < 4) || (hour("UTC") >= 6 && hour("UTC") < 10)) ? tier("peak", p * 1.32 + cr * 0.044 + c * 3.96) : tier("off_peak", p * 0.66 + cr * 0.022 + c * 1.98)',
)
assert.equal(timeExpr.ok, true)
assert.equal(timeExpr.unitPrices.input, 0.66)
assert.equal(timeExpr.unitPrices.output, 1.98)
assert.equal(timeExpr.unitPrices.cacheRead, 0.022)
assert.equal(timeExpr.peakWindows.maxMultiplier, 2)
assert.equal(timeExpr.peakWindows.timezone, 'UTC')
assert.equal(timeExpr.peakWindows.weekdaysOnly, true)
assert.deepEqual(timeExpr.peakWindows.periods.map((p) => `${p.start}-${p.end}`), ['01:00-04:00', '06:00-10:00'])

// 系数四舍五入过（0.066667 vs 0.033334）也要认出是同一个 2 倍峰谷
const roundedPeak = summarizeBillingExpr(
  '((hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12) || (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18)) ? tier("peak", p * 2 + cr * 0.066667 + c * 8) : tier("off_peak", p * 1 + cr * 0.033334 + c * 4)',
)
assert.equal(roundedPeak.ok, true)
assert.equal(roundedPeak.peakWindows?.maxMultiplier, 2)
assert.equal(roundedPeak.unitPrices.input, 1)

// 固定价（按张 / 按次）
const imageExpr = summarizeBillingExpr('tier("image", fixed(0.04)) * image_count')
assert.equal(imageExpr.ok, true)
assert.equal(imageExpr.billingMode, 'image')
assert.equal(imageExpr.fixedPrice, 0.04)
const requestExpr = summarizeBillingExpr('tier("request", 0.6)')
assert.equal(requestExpr.ok, true)
assert.equal(requestExpr.billingMode, 'per_request')
assert.equal(requestExpr.fixedPrice, 0.6)

// 不支持的结构要明确失败，不猜价
assert.equal(summarizeBillingExpr('tier("standard", p * c)').ok, false)
assert.equal(summarizeBillingExpr('header("x") == "1" ? tier("a", p * 1) : tier("b", p * 2)').ok, false)

// ---------------------------------------------------------------- 整张价目表

const payload = {
  data: [
    {
      model_name: 'gemini-3.5-flash',
      enable_groups: ['gemini-a'],
      quota_type: 0,
      model_ratio: 37.5,
      completion_ratio: 4,
      billing_mode: 'tiered_expr',
      billing_expr: 'tier("standard", p * 1.5 + cr * 0.15 + ai * 1.5 + c * 9)',
    },
    {
      model_name: 'deepseek-v4-pro',
      enable_groups: ['Deepseek官Key', '国模'],
      quota_type: 0,
      model_ratio: 37.5,
      completion_ratio: 1,
      billing_mode: 'tiered_expr',
      billing_expr:
        'weekday("UTC") >= 1 && weekday("UTC") <= 5 && ((hour("UTC") >= 1 && hour("UTC") < 4) || (hour("UTC") >= 6 && hour("UTC") < 10)) ? tier("peak", p * 1.32 + cr * 0.044 + c * 3.96) : tier("off_peak", p * 0.66 + cr * 0.022 + c * 1.98)',
      group_billing_expr: {
        'Deepseek官Key':
          '((hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12) || (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18)) ? tier("peak", p * 9 + cr * 0.3 + c * 27) : tier("off_peak", p * 4.5 + cr * 0.15 + c * 13.5)',
      },
    },
    {
      model_name: 'gpt-image-2',
      enable_groups: ['gpt-images'],
      quota_type: 1,
      model_ratio: 0,
      model_price: 0.04,
      billing_mode: 'tiered_expr',
      billing_expr: 'tier("image", fixed(0.04)) * image_count',
    },
    {
      model_name: 'muse-video',
      enable_groups: ['videos'],
      billing_mode: 'tiered_expr',
      billing_expr: 'tier("request", 0.6)',
    },
    {
      model_name: 'gpt-6-sol',
      enable_groups: ['gpt-any'],
      quota_type: 0,
      model_ratio: 1,
      completion_ratio: 5,
      cache_ratio: 0.1,
    },
  ],
  group_ratio: {
    'gemini-a': 0.35,
    'Deepseek官Key': 0.29,
    '国模': 0.18,
    'gpt-images': 1,
    videos: 1,
    'gpt-any': 0.135,
  },
}

assert.equal(isNewApiPricingPayload(payload), true)
assert.equal(isNewApiPricingPayload({ data: { model_ratio: {} }, group_ratio: {} }), false)

const built = buildNewApiPricing(payload)
assert.equal(built.source, 'new-api-pricing')
assert.equal(built.groups.length, 6)
assert.equal(built.unsupported.length, 0)
const pick = (name, group) => built.byGroup.find((e) => e.name === name && e.group === group)

const geminiEntry = pick('gemini-3.5-flash', 'gemini-a')
assert.equal(geminiEntry.rate, 0.35)
assert.equal(geminiEntry.inPrice, 1.5)
assert.equal(geminiEntry.outPrice, 9)
assert.equal(geminiEntry.cacheReadPrice, 0.15)
// 成交价 = 原价 × group_ratio
assert.equal(Math.round(geminiEntry.inPrice * 0.35 * 1000) / 1000, 0.525)

const dsDefault = pick('deepseek-v4-pro', '国模')
assert.equal(dsDefault.inPrice, 0.66)
assert.equal(dsDefault.outPrice, 1.98)
assert.equal(dsDefault.peakWindows.maxMultiplier, 2)
assert.equal(dsDefault.peakWindows.timezone, 'UTC')
assert.equal(dsDefault.peakWindows.weekdaysOnly, true)

// group_billing_expr 优先于 billing_expr
const dsOverride = pick('deepseek-v4-pro', 'Deepseek官Key')
assert.equal(dsOverride.inPrice, 4.5)
assert.equal(dsOverride.outPrice, 13.5)
assert.equal(dsOverride.peakWindows.timezone, 'Asia/Shanghai')
assert.deepEqual(dsOverride.peakWindows.periods.map((p) => `${p.start}-${p.end}`), ['09:00-12:00', '14:00-18:00'])

const imageEntry = pick('gpt-image-2', 'gpt-images')
assert.equal(imageEntry.billingMode, 'image')
assert.equal(imageEntry.callPrice, 0.04)
const videoEntry = pick('muse-video', 'videos')
assert.equal(videoEntry.billingMode, 'per_request')
assert.equal(videoEntry.callPrice, 0.6)

const classic = pick('gpt-6-sol', 'gpt-any')
assert.equal(classic.billingMode, 'token')
assert.equal(classic.inPrice, 2)
assert.equal(classic.outPrice, 10)
assert.equal(classic.cacheReadPrice, 0.2)

// 落价链路：原价 × group_ratio → 成交价；时间分档 → 谷价 + 峰倍率
{
  const offer = { id: 'o1', modelKey: 'gemini-3.5-flash', group: 'gemini-a' }
  const via = applySitePricing(offer, {
    exact: geminiEntry,
    rate: 0.35,
    sitePrice: geminiEntry,
    hasBench: true,
    currency: 'CNY',
    benchCurrency: 'CNY',
    bench: { in: 1.5, out: 9, currency: 'CNY' },
    sitePublishesGroups: true,
  })
  assert.equal(via, 'site-base')
  assert.equal(offer.inPrice, 0.525)
  assert.equal(offer.outPrice, 3.15)
}
{
  const offer = { id: 'o2', modelKey: 'deepseek-v4-pro', group: 'Deepseek官Key' }
  const via = applySitePricing(offer, {
    exact: dsOverride,
    rate: 0.29,
    sitePrice: dsOverride,
    hasBench: true,
    currency: 'CNY',
    benchCurrency: 'CNY',
    bench: { in: 9, out: 27, currency: 'CNY' },
    sitePublishesGroups: true,
  })
  assert.equal(via, 'site-base')
  assert.equal(offer.inPrice, 2.61)
  assert.equal(offer.outPrice, 7.83)
  assert.equal(offer.offPeakIn, 1.305)
  assert.equal(offer.offPeakOut, 3.915)
  assert.equal(offer.peakBasis, 'offpeak')
  assert.equal(offer.peakFactor, 2)
}
{
  // 没有基准价时也要按站点声明的时段倍率落峰价/谷价
  const offer = { id: 'o3', modelKey: 'deepseek-flash', group: 'Deepseek官Key' }
  const via = applySitePricing(offer, {
    exact: null,
    rate: 0.29,
    sitePrice: {
      inPrice: 1,
      outPrice: 4,
      billingMode: 'token',
      peakWindows: { timezone: 'Asia/Shanghai', weekdaysOnly: false, periods: [], maxMultiplier: 2 },
    },
    hasBench: false,
    currency: 'CNY',
    sitePublishesGroups: true,
  })
  assert.equal(via, 'manual')
  assert.equal(offer.offPeakIn, 0.29)
  assert.equal(offer.offPeakOut, 1.16)
  assert.equal(offer.inPrice, 0.58)
  assert.equal(offer.outPrice, 2.32)
  assert.equal(offer.peakBasis, 'offpeak')
  assert.equal(offer.peakFactor, 2)
}

// ---------------------------------------------------------------- 网络层：来源选择与文案

const originalFetch = globalThis.fetch
const stubFetch = (handler) => {
  globalThis.fetch = async (url, init = {}) => handler(String(url), init)
}
const jsonResponse = (body, status = 200, headers = {}) => {
  const h = new Headers({ 'content-type': 'application/json', ...headers })
  return new Response(JSON.stringify(body), { status, headers: h })
}
const notFound = () => new Response(JSON.stringify({ success: false, message: 'not found' }), { status: 404 })

try {
  // 1) 只有新版 /api/pricing 可达 → 直接走 new-api-pricing
  stubFetch((url) => {
    if (url.endsWith('/api/pricing')) return jsonResponse(payload)
    return notFound()
  })
  const pricing = await fetchProviderPricing({ baseUrl: 'https://example.test/v1', adminToken: '', kind: 'new-api' })
  assert.equal(pricing.source, 'new-api-pricing')
  assert.equal(pricing.byGroup.length, 6)

  const ratioTable = await fetchRatioTable({ baseUrl: 'https://example.test/v1' })
  assert.equal(ratioTable.ok, true)
  assert.equal(ratioTable.source, 'pricing')
  assert.equal(ratioTable.groups.find((g) => g.name === 'gemini-a').rate, 0.35)
  assert.equal(ratioTable.models.length, 5)

  // 2) 新版结构但表达式无法换算 → NO_PRICING_SOURCE + 准确文案（不提示「填令牌」）
  stubFetch((url) => {
    if (url.endsWith('/api/pricing')) {
      return jsonResponse({
        data: [
          {
            model_name: 'weird-model',
            enable_groups: ['g'],
            billing_mode: 'tiered_expr',
            billing_expr: 'tier("standard", p * c)',
          },
        ],
        group_ratio: { g: 1 },
      })
    }
    return notFound()
  })
  let unsupportedError = null
  try {
    await fetchProviderPricing({ baseUrl: 'https://example.test/v1', adminToken: '', kind: 'new-api' })
  } catch (error) {
    unsupportedError = error
  }
  assert.ok(unsupportedError, '无法换算时应抛错')
  assert.equal(unsupportedError.code, 'NO_PRICING_SOURCE')
  assert.match(unsupportedError.message, /tiered_expr/)
  assert.match(unsupportedError.message, /weird-model/)
  assert.ok(!unsupportedError.message.includes('填一个「令牌」'))

  // 3) 新版 Cookie 刷新：带 Cookie、解析 access_token、回传轮换后的 refresh token
  let seenCookie = ''
  let refreshCalls = 0
  stubFetch((url, init) => {
    if (url.endsWith('/api/user/auth/refresh')) {
      refreshCalls += 1
      seenCookie = init.headers?.Cookie || ''
      if (refreshCalls === 1) return jsonResponse({ success: false, code: 'AUTH_REFRESH_RACE', message: 'race' }, 409)
      const headers = new Headers({ 'content-type': 'application/json' })
      headers.append('set-cookie', 'new_api_refresh=rotated-cookie; Path=/api/user/auth; HttpOnly; Secure')
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            access_token: 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.sig',
            token_type: 'Bearer',
            access_expires_at: 4102444800,
            user: { id: 7 },
            session: { sid: 's1' },
          },
        }),
        { status: 200, headers },
      )
    }
    return notFound()
  })
  const refreshed = await refreshProviderToken({
    baseUrl: 'https://example.test/v1',
    refreshToken: 'old-cookie',
    kind: 'new-api',
  })
  assert.equal(refreshCalls, 2, '409 应重试一次')
  assert.equal(seenCookie, 'new_api_refresh=old-cookie')
  assert.equal(refreshed.token, 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.sig')
  assert.equal(refreshed.refreshToken, 'rotated-cookie')
  assert.equal(refreshed.kind, 'new-api')
  assert.equal(String(refreshed.userId), '7')
  assert.ok(refreshed.expiresAt)

  // 4) 令牌列表只返回掩码 Key：有「查看完整密钥」权限时调 reveal 接口换回完整 Key
  stubFetch((url) => {
    if (url.includes('/api/token/batch/keys')) {
      return jsonResponse({ success: true, data: { keys: { '1': 'ENwABCDEFGH1234567890' } } })
    }
    if (url.includes('/api/token/1/key')) {
      return jsonResponse({ success: true, data: { key: 'ENwABCDEFGH1234567890' } })
    }
    if (url.includes('/api/token')) {
      return jsonResponse({
        data: {
          items: [
            { id: 1, name: 'ds官key', key: 'ENw***Q9x', group: 'Deepseek官Key' },
          ],
        },
      })
    }
    return notFound()
  })
  const revealedList = await fetchTokenList({ baseUrl: 'https://example.test/v1', adminToken: 't' })
  assert.equal(revealedList.items.length, 1)
  assert.equal(revealedList.items[0].masked, false)
  assert.equal(revealedList.items[0].key, 'ENwABCDEFGH1234567890')
  assert.equal(matchTokenBySecret(revealedList.items, 'sk-ENwABCDEFGH1234567890')?.name, 'ds官key')

  // 5) 没有 reveal 权限（403）：保持 masked，且不能参与匹配
  stubFetch((url) => {
    if (url.includes('/api/token/batch/keys') || url.includes('/api/token/1/key')) {
      return jsonResponse({ success: false, message: 'Unauthorized, insufficient privileges' }, 403)
    }
    if (url.includes('/api/token')) {
      return jsonResponse({
        data: {
          items: [
            { id: 1, name: 'ds官key', key: 'ENw***Q9x', group: 'Deepseek官Key' },
          ],
        },
      })
    }
    return notFound()
  })
  const maskedList = await fetchTokenList({ baseUrl: 'https://example.test/v1', adminToken: 't' })
  assert.equal(maskedList.items[0].masked, true)
  assert.equal(matchTokenBySecret(maskedList.items, 'sk-ENwABCDEFGH123456'), null)
  assert.equal(
    matchTokenBySecret([{ key: 'ENwABCDEFGH123456', name: 'full' }], 'sk-ENwABCDEFGH123456')?.name,
    'full',
  )
} finally {
  globalThis.fetch = originalFetch
}

console.log('✓ 新版 new-api 价目表适配 + Cookie 刷新 全部通过')
