/**
 * 进程内可观测性计数：QPS、状态码分布、延迟分位数、每站失败与连续失败。
 *
 * ## 三条硬规矩
 *
 * 1. **不拖慢热路径**：全部是定长环形缓冲 + 计数自增，插入 O(1)、不排序、不分配大对象；
 *    只有 `/api/metrics` 真正被调用时才排序算分位数。
 * 2. **结构有界**：provider 与 model 各最多 `MAX_KEYS` 个条目，超了按最早写入淘汰；
 *    延迟样本每个键固定 `LATENCY_SAMPLES` 个。**没有无界 Map / 无界数组**。
 *    内存上限 ≈ (200 站 + 200 模型) × (128 样本 × 8 字节) ≈ 400KB，另加常数级计数。
 * 3. **不持久化**：进程重启即清零。这是「此刻快照」，不是台账；要查历史去审计日志
 *    （`~/.manage-api/audit/`）与决策日志。别把它当账本用。
 */

/** 每个键保留的延迟样本数。128 个够算 p50/p90/p99，又不至于让内存随请求量涨 */
export const LATENCY_SAMPLES = 128
/** provider / modelKey 两个维度的条目上限（超出按最早写入淘汰） */
export const MAX_KEYS = 200

/** 固定长度环形缓冲：满了覆盖最旧的，内存永远不变 */
function createRing(size) {
  const values = new Array(size).fill(0)
  let count = 0
  let cursor = 0
  return {
    push(value) {
      values[cursor] = Number.isFinite(value) ? value : 0
      cursor = (cursor + 1) % size
      if (count < size) count += 1
    },
    /** 取出当前样本（无序；算分位数时再排序）。返回副本，调用方改不到内部 */
    samples() {
      return count === size ? values.slice(0) : values.slice(0, count)
    },
    get size() {
      return size
    },
    get count() {
      return count
    },
  }
}

/** 分位数：最近样本排序后线性取位。NaN/负数在 push 时已被挡掉 */
export function percentile(list, p) {
  const arr = (Array.isArray(list) ? list : []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (arr.length === 0) return null
  const ratio = Math.min(Math.max(Number(p) || 0, 0), 1)
  // 取「不超过该比例的最大名次」（nearest-rank 偏下）：100 个样本 1..100 时
  // p50 = 50、p90 = 90、p99 = 99。用 Math.round 会在 p50 上给出 51，
  // 让「中位数」看起来偏移一格。
  const idx = Math.min(arr.length - 1, Math.max(0, Math.floor(ratio * (arr.length - 1))))
  return Math.round(arr[idx] * 1000) / 1000
}

/**
 * 一个计数单元：请求数 / 成功 / 失败 / 连续失败 / 延迟环。
 * 连续失败是熔断器的输入（第三项要用），这里先维护好。
 */
function createBucket() {
  return {
    requests: 0,
    ok: 0,
    failed: 0,
    consecutiveFailures: 0,
    lastFailureAt: null,
    lastOkAt: null,
    ring: createRing(LATENCY_SAMPLES),
  }
}

function createMetrics() {
  return {
    startedAt: Date.now(),
    total: { requests: 0, ok: 0, failed: 0, byStatus: Object.create(null) },
    providers: new Map(),
    models: new Map(),
  }
}

/** 单例：daemon 进程内共享。测试里用 resetMetrics() 清空 */
let state = createMetrics()

export function resetMetrics() {
  state = createMetrics()
}

/** 取（或建）桶；超出上限就淘汰最早写入的那个，保证 Map 有界 */
function bucketOf(map, key) {
  let bucket = map.get(key)
  if (bucket) return bucket
  if (map.size >= MAX_KEYS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  bucket = createBucket()
  map.set(key, bucket)
  return bucket
}

/** 从失败文本里取上游状态码；取不到当 0（= 没拿到 HTTP 响应，如连接层错误） */
export function statusOfText(text) {
  const m = /HTTP\s+(\d{3})/i.exec(String(text || ''))
  return m ? Number(m[1]) : 0
}

/**
 * 记一次上游尝试。**热路径调用，必须 O(1) 且不抛。**
 *
 * @param {{providerId?:string, modelKey?:string, ok?:boolean, status?:number,
 *          latencyMs?:number, error?:string, now?:number}} input
 */
export function recordAttempt({ providerId = '', modelKey = '', ok = true, status = 0, latencyMs = 0, error = '', now = Date.now() } = {}) {
  try {
    const success = ok !== false
    const code = Number.isFinite(status) && status > 0 ? status : success ? 200 : statusOfText(error)
    state.total.requests += 1
    if (success) state.total.ok += 1
    else state.total.failed += 1
    const codeKey = code ? String(code) : '0'
    state.total.byStatus[codeKey] = (state.total.byStatus[codeKey] || 0) + 1

    for (const [map, key] of [
      [state.providers, String(providerId || '')],
      [state.models, String(modelKey || '')],
    ]) {
      if (!key) continue
      const bucket = bucketOf(map, key)
      bucket.requests += 1
      if (success) {
        bucket.ok += 1
        bucket.consecutiveFailures = 0
        bucket.lastOkAt = now
        bucket.ring.push(latencyMs)
      } else {
        bucket.failed += 1
        bucket.consecutiveFailures += 1
        bucket.lastFailureAt = now
        // 失败也记延迟（失败也要知道卡了多久），但只有成功的才代表「服务延迟」
        bucket.ring.push(latencyMs)
      }
    }
  } catch {
    // 计数出错绝不能影响请求
  }
}

/** 把一个桶摊平成对外字段（排序算分位数只发生在这里） */
function summarizeBucket(key, bucket) {
  const samples = bucket.ring.samples()
  return {
    key,
    requests: bucket.requests,
    ok: bucket.ok,
    failed: bucket.failed,
    consecutiveFailures: bucket.consecutiveFailures,
    lastFailureAt: bucket.lastFailureAt ? new Date(bucket.lastFailureAt).toISOString() : null,
    p50: percentile(samples, 0.5),
    p90: percentile(samples, 0.9),
    p99: percentile(samples, 0.99),
    samples: samples.length,
  }
}

/** 估算常驻内存：延迟样本是唯一的变量，其余是常数级计数 */
export function estimateBytes() {
  const perKey = LATENCY_SAMPLES * 8 + 64
  return (state.providers.size + state.models.size) * perKey + 2048
}

/**
 * 对外快照。字段名固定（测试锁形状），新增字段只能加不能改名。
 *
 * @param {{circuit?:object}} extra 熔断器状态由第三项填入（现在占位）
 */
export function metricsSnapshot({ circuit = null } = {}) {
  const byProvider = [...state.providers.entries()].map(([key, b]) => summarizeBucket(key, b))
  const byModel = [...state.models.entries()].map(([key, b]) => summarizeBucket(key, b))
  // 稳定排序：调用方 diff/展示都不会因为 Map 顺序抖动而变
  byProvider.sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key))
  byModel.sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key))
  return {
    since: new Date(state.startedAt).toISOString(),
    uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
    requests: {
      total: state.total.requests,
      ok: state.total.ok,
      failed: state.total.failed,
      byStatus: { ...state.total.byStatus },
    },
    providers: byProvider,
    models: byModel,
    circuit: circuit || { enabled: false, open: 0, halfOpen: 0, closed: 0, providers: [] },
    limits: { latencySamplesPerKey: LATENCY_SAMPLES, maxKeysPerDimension: MAX_KEYS },
    estimateBytes: estimateBytes(),
    note: '进程内快照，重启清零；历史请查审计日志与决策日志',
  }
}
