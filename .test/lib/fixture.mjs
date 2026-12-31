/**
 * 确定性虚构数据夹具：给需要 daemon /api/state 的测试用。
 *
 * 为什么不用真实数据目录：真实库是用户私有数据，内容不可控，换台机器就没了，
 * 而且会把真实站点、Key 尾号和用量带进测试输出（AGENTS.md：不得提交真实数据）。
 * 这里只写虚构站点、虚构模型名和虚构探测记录，任何机器上跑出来都一样。
 *
 * 写出的文件：db.json、benchmark.json、usage.json（与 seed-showcase 同一结构）。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const TEST_MODEL = 'demo-model'

const ISO = (offsetMs = 0) => new Date(Date.now() - offsetMs).toISOString()

/** 一条「健康」探测记录；可按需覆盖字段。 */
export function makeProbe(overrides = {}) {
  return {
    id: `r_${Math.random().toString(36).slice(2, 10)}`,
    ts: ISO(60 * 1000),
    ok: true,
    model: TEST_MODEL,
    offerId: null,
    providerId: null,
    modelKey: TEST_MODEL,
    latencyMs: 400,
    ttftMs: 100,
    fingerprintOk: true,
    fingerprintRaw: null,
    truncated: false,
    truncationDetail: null,
    billingInflated: false,
    billingCheckVersion: 2,
    billedInputInflated: false,
    cacheSupported: true,
    cacheHitRate: 0,
    cacheDetail: null,
    promptTokens: 100,
    completionTokens: 100,
    finishReason: 'stop',
    identityClaim: null,
    error: null,
    ...overrides,
  }
}

/** 一组 3 条健康探测，保证评分新鲜、样本量足够。 */
export function healthyProbes(offer, { cacheHitRate = 0, ttftMs = 100, latencyMs = 400 } = {}) {
  return [0, 1, 2].map((i) =>
    makeProbe({
      id: `r_${offer.id}_${i}`,
      ts: ISO((i + 1) * 60 * 1000),
      offerId: offer.id,
      providerId: offer.providerId,
      modelKey: offer.modelKey,
      upstreamName: offer.upstreamName,
      model: offer.upstreamName,
      cacheHitRate,
      ttftMs: ttftMs + i * 5,
      latencyMs: latencyMs + i * 10,
    }),
  )
}

export async function writeFixture(home, { providers, credentials, offers, probes, benchmarks, settings = {} }) {
  await mkdir(home, { recursive: true })
  const db = {
    version: 3,
    settings: {
      fxUsdCny: 7.2,
      fx: {
        base: 'USD',
        rates: { USD: 1, CNY: 7.2 },
        updatedAt: ISO(60 * 60 * 1000),
        source: 'manual',
        manual: true,
      },
      blendInputWeight: 0.25,
      probeTimeoutMs: 5000,
      probeIntervalMinutes: 0,
      scoreMaxAgeHours: 6,
      monitorIntervalMinutes: 0,
      balanceWarnUsd: 0,
      displayCurrency: 'USD',
      quotaRate: 1,
      proxyUrl: 'direct',
      stickinessPct: 0,
      decisionMode: 'value',
      costBasis: 'conservative',
      allowUntrusted: false,
      costProfile: {
        mode: 'expected',
        inputShare: 'auto',
        cacheSource: 'probe',
        cacheDiscount: 0.9,
        cacheDiscountEnabled: true,
      },
      gateway: { enabled: true, keys: [] },
      ignoredModels: [],
      panelIgnoredModels: [],
      priceListManual: {},
      ...settings,
    },
    providers,
    credentials,
    offers,
    probes,
    manualOrder: {},
    routing: [],
    traffic: {},
  }
  await writeFile(join(home, 'db.json'), JSON.stringify(db, null, 2), 'utf8')
  await writeFile(join(home, 'benchmark.json'), JSON.stringify(benchmarks || {}, null, 2), 'utf8')
  await writeFile(join(home, 'usage.json'), JSON.stringify({ version: 1, days: {} }, null, 2), 'utf8')
  return db
}
