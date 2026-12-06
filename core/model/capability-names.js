/**
 * 模型名归一化 + 官方厂商家族白名单。
 *
 * 只为一件事存在：在 models.dev 官方目录里，按「模型名属于哪个厂商家族」找到
 * **对应厂商自己的条目**，绝不让转售商（wafer.ai、volcengine 里的 deepseek、
 * 各个中转）顶替官方数字。
 *
 * 两条规则一起用才安全：
 *   1. `officialProvidersFor(name)` 按模型名前缀判断它属于哪个家族、允许哪些 provider id；
 *   2. 生成目录时只在「provider.id ∈ 该家族允许的 provider」时才收录，
 *      所以 volcengine 下挂的 deepseek-v4-1-flash 会被排除（它属于 deepseek 家族，
 *      但 volcengine 不在 deepseek 家族的允许列表里）。
 *
 * 归一化（大小写 / 分隔符 / 尾部修饰）必须在「生成」和「运行时查表」两处完全一致，
 * 否则同一个模型两边算出的键对不上——所以集中在这一个文件里，两边都 import。
 */

/** 厂商家族 → 允许的 models.dev provider id + 模型名前缀。顺序无关，匹配用前缀。 */
export const MODEL_FAMILIES = Object.freeze([
  { providers: ['anthropic'], prefixes: ['claude'] },
  { providers: ['zai'], prefixes: ['glm'] },
  { providers: ['google'], prefixes: ['gemini'] },
  { providers: ['openai'], prefixes: ['gpt'] },
  { providers: ['alibaba'], prefixes: ['qwen'] },
  { providers: ['deepseek'], prefixes: ['deepseek'] },
  { providers: ['minimax'], prefixes: ['minimax'] },
  { providers: ['moonshotai'], prefixes: ['kimi', 'moonshot'] },
  { providers: ['xai'], prefixes: ['grok'] },
  { providers: ['meta'], prefixes: ['llama'] },
  { providers: ['stepfun'], prefixes: ['step'] },
  // bytedance 在 api.json 里没有独立 provider，豆包系挂在 volcengine 下；两个都允许
  { providers: ['bytedance', 'volcengine'], prefixes: ['seed'] },
])

/**
 * 显式别名：**站点用的名字 → models.dev 官方 modelId**，整名精确匹配（不是子串）。
 *
 * 为什么单独一张表、而不是做成模糊规则：模型名差一个字符就是另一个版本
 * （`k3` 是 Kimi K3 的缩写，`k3.1` 是另一个模型），模糊匹配迟早把 A 的能力
 * 套到 B 上。所以这里只放「能指名道姓确认是同一个模型」的映射，且必须整名相等。
 *
 * `source` 说明这条映射凭什么可信：
 *   - `alias`          厂商/站点的公认缩写，官方目录里存在同名长名条目（如 k3 → kimi-k3）
 *   - `manual-confirmed` 目录里没有对应版本、经人确认「按某个官方条目算」（本轮**没有**这种条目）
 */
export const MODEL_ALIASES = Object.freeze({
  k3: Object.freeze({ target: 'kimi-k3', source: 'alias', note: 'Kimi K3 的通用缩写' }),
})

/**
 * 把一个站点模型名按显式别名表换成官方 modelId。
 * @param {string} raw 站点/清单里的模型名
 * @returns {{ target: string, source: string, note?: string }|null} 没有别名返回 null
 */
export function aliasTargetOf(raw) {
  const key = normalizeModelName(raw)
  if (!key) return null
  const hit = Object.prototype.hasOwnProperty.call(MODEL_ALIASES, key) ? MODEL_ALIASES[key] : null
  return hit ? { ...hit } : null
}

/** 尾部这些修饰只是转售/版本噪声，不影响「是不是同一个模型」，归一化时剥掉。 */
const TAIL_TAGS = ['preview', 'exp', 'latest', 'beta']

/**
 * 模型名归一化：小写、分隔符统一成 `-`、剥掉尾部修饰（可连续，如 -preview-beta）。
 * 例：`GLM-5.3-FlashX` → `glm-5-3-flashx`；`claude-opus-4.5` → `claude-opus-4-5`。
 */
export function normalizeModelName(raw) {
  let s = String(raw || '').trim().toLowerCase()
  s = s.replace(/[_\s./]+/g, '-')
  s = s.replace(/-+/g, '-').replace(/^-|-$/g, '')
  let changed = true
  while (changed) {
    changed = false
    for (const tag of TAIL_TAGS) {
      if (s.endsWith(`-${tag}`)) {
        s = s.slice(0, -(tag.length + 1)).replace(/-$/, '')
        changed = true
      }
    }
  }
  return s
}

/** 所有已知家族的模型名前缀，长前缀优先（kimi 不会被 k 抢）。 */
const FAMILY_PREFIXES = Object.freeze(
  [...new Set(MODEL_FAMILIES.flatMap((family) => family.prefixes))].sort((a, b) => b.length - a.length),
)

/**
 * 归一化之后的查表候选：站点与官方对「厂名前缀和数字之间要不要分隔符」写法不一致。
 *
 * 实例：models.dev 是 `qwen3.8-max`（归一化 `qwen3-8-max`），中转站常写成
 * `qwen-3.8-max`（归一化 `qwen-3-8-max`）——同一个模型，两个键。只在查表时兼容，
 * **不改归一化主规则**（`qwen3-8-max` 这种本来就正确的写法不能被改坏）。
 *
 * 只对「已知家族前缀 + 紧跟数字」这一种形状增删分隔符，别的一律不动，
 * 避免把 `k3` 之类的缩写误配成 `kimi-k3`。
 *
 * @param {string} raw 站点/清单里的模型名
 * @returns {string[]} 主键在前，变体在后，已去重
 */
export function nameVariants(raw) {
  const base = normalizeModelName(raw)
  if (!base) return []
  // 显式别名优先：k3 → kimi-k3。别名是整名精确匹配，不做模糊推断。
  const alias = aliasTargetOf(base)
  const out = alias ? [normalizeModelName(alias.target), base] : [base]
  for (const prefix of FAMILY_PREFIXES) {
    if (base.startsWith(`${prefix}-`)) {
      const rest = base.slice(prefix.length + 1)
      if (/^\d/.test(rest) && !out.includes(prefix + rest)) out.push(prefix + rest)
      continue
    }
    if (base.startsWith(prefix)) {
      const rest = base.slice(prefix.length)
      if (/^\d/.test(rest) && !out.includes(`${prefix}-${rest}`)) out.push(`${prefix}-${rest}`)
    }
  }
  return out
}

/**
 * 这个模型名属于哪个官方家族、允许哪些 provider id。不是已知家族返回 null。
 * @param {string} rawName
 * @returns {string[]|null}
 */
export function officialProvidersFor(rawName) {
  const n = normalizeModelName(rawName)
  if (!n) return null
  for (const family of MODEL_FAMILIES) {
    for (const prefix of family.prefixes) {
      if (n === prefix) return family.providers.slice()
      // 必须先真的以该前缀开头，再看紧跟的是分隔符（claude-…）或数字（qwen3.7 / qwen4-max）。
      // 只认这两种，避免 kimi 命中 k3、seed 命中 senseaudio 这类误配。
      if (!n.startsWith(prefix)) continue
      const rest = n.slice(prefix.length)
      if (rest && /^[-\d]/.test(rest)) return family.providers.slice()
    }
  }
  return null
}

/**
 * 判断一个（providerId, modelId）是不是「该模型自己厂商的官方条目」。
 * 转售商挂同一模型名会返回 false —— 这就是「不拿转售商冒充官方」的那道闸。
 * @param {string} providerId
 * @param {string} modelId
 */
export function isOfficialEntry(providerId, modelId) {
  const allowed = officialProvidersFor(modelId)
  return Boolean(allowed && allowed.includes(String(providerId || '')))
}
