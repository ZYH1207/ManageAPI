/**
 * 新版 new-api（v1.0.0-rc.53+ 魔改）的 /api/pricing 适配。
 *
 * 新版把价目表改成了：
 *   { data: [{ model_name, enable_groups, quota_type, model_ratio, model_price,
 *              completion_ratio, cache_ratio, create_cache_ratio,
 *              billing_mode: 'tiered_expr', billing_expr, group_billing_expr }],
 *     group_ratio: { 分组名: 倍率 } }
 *
 * 与旧版（model_ratio / model_price 是 map）不同，单价写在 billing_expr 里：
 *   tier("standard", p * 1.5 + cr * 0.075 + ai * 1.5 + c * 7.5)
 *   len <= 272000 ? tier("0_272k", ...) : tier("272k_plus", ...)
 *   weekday("UTC") >= 1 && ... ? tier("peak", ...) : tier("off_peak", ...)
 *   tier("image", fixed(0.04)) * image_count
 *
 * 口径（与站点前端一致，见前端 $P={M:1,K:1e3} 的换算）：
 *   - 表达式系数本身就是「每百万 token 的价格」
 *   - 最终成交价 = 系数 × group_ratio[分组]（由 applySitePricing 统一乘）
 *   - fixed(x) 按次/按张：成交价 = x × group_ratio（调用方直接落 callPrice，不再乘倍率）
 *   - 没有 billing_expr 的旧式行仍按 2 × model_ratio 换算
 *
 * 安全：表达式由本文件的小型解析器求值，绝不用 eval。
 */

import { normalizeModelKey } from './inventory.js'

const TOKEN_VARS = new Set(['p', 'c', 'cr', 'cc', 'cc1h', 'cc12h', 'ai', 'ao', 'img', 'img_o', 'img_cr'])
const TIME_FUNCS = new Set(['weekday', 'hour'])

// ------------------------------------------------------------------ 词法 / 语法

function tokenize(source) {
  const text = String(source || '')
  const tokens = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      let j = i
      while (j < text.length && /[0-9]/.test(text[j])) j += 1
      if (text[j] === '.') {
        j += 1
        while (j < text.length && /[0-9]/.test(text[j])) j += 1
      }
      if (text[j] === 'e' || text[j] === 'E') {
        let k = j + 1
        if (text[k] === '+' || text[k] === '-') k += 1
        if (/[0-9]/.test(text[k] || '')) {
          j = k
          while (j < text.length && /[0-9]/.test(text[j])) j += 1
        }
      }
      const value = Number(text.slice(i, j))
      if (!Number.isFinite(value)) throw new Error(`无效数字：${text.slice(i, j)}`)
      tokens.push({ type: 'num', value, pos: i })
      i = j
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      let value = ''
      while (j < text.length && text[j] !== quote) {
        if (text[j] === '\\' && j + 1 < text.length) { value += text[j + 1]; j += 2; continue }
        value += text[j]
        j += 1
      }
      if (text[j] !== quote) throw new Error('字符串没有闭合')
      tokens.push({ type: 'str', value, pos: i })
      i = j + 1
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j += 1
      tokens.push({ type: 'ident', value: text.slice(i, j), pos: i })
      i = j
      continue
    }
    const two = text.slice(i, i + 2)
    if (['>=', '<=', '==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two, pos: i })
      i += 2
      continue
    }
    if ('+-*/(),?:<>!'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, pos: i })
      i += 1
      continue
    }
    throw new Error(`无法识别的字符 ${JSON.stringify(ch)}（位置 ${i}）`)
  }
  return tokens
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens
    this.i = 0
  }
  peek() { return this.tokens[this.i] }
  next() { return this.tokens[this.i++] }
  isOp(value) {
    const t = this.peek()
    return Boolean(t && t.type === 'op' && t.value === value)
  }
  expectOp(value) {
    const t = this.next()
    if (!t || t.type !== 'op' || t.value !== value) throw new Error(`缺少 ${value}`)
    return t
  }
  parse() {
    const node = this.parseConditional()
    if (this.i < this.tokens.length) throw new Error(`多余的内容（位置 ${this.peek()?.pos}）`)
    return node
  }
  parseConditional() {
    const test = this.parseOr()
    if (this.isOp('?')) {
      this.next()
      const cons = this.parseConditional()
      this.expectOp(':')
      const alt = this.parseConditional()
      return { kind: 'cond', test, cons, alt }
    }
    return test
  }
  parseOr() {
    let left = this.parseAnd()
    while (this.isOp('||')) {
      this.next()
      left = { kind: 'binary', op: '||', left, right: this.parseAnd() }
    }
    return left
  }
  parseAnd() {
    let left = this.parseComparison()
    while (this.isOp('&&')) {
      this.next()
      left = { kind: 'binary', op: '&&', left, right: this.parseComparison() }
    }
    return left
  }
  parseComparison() {
    let left = this.parseAdditive()
    const t = this.peek()
    if (t && t.type === 'op' && ['>=', '<=', '>', '<', '==', '!='].includes(t.value)) {
      this.next()
      left = { kind: 'binary', op: t.value, left, right: this.parseAdditive() }
    }
    return left
  }
  parseAdditive() {
    let left = this.parseMultiplicative()
    while (this.isOp('+') || this.isOp('-')) {
      const op = this.next().value
      left = { kind: 'binary', op, left, right: this.parseMultiplicative() }
    }
    return left
  }
  parseMultiplicative() {
    let left = this.parseUnary()
    while (this.isOp('*') || this.isOp('/')) {
      const op = this.next().value
      left = { kind: 'binary', op, left, right: this.parseUnary() }
    }
    return left
  }
  parseUnary() {
    if (this.isOp('-') || this.isOp('!')) {
      const op = this.next().value
      return { kind: 'unary', op, operand: this.parseUnary() }
    }
    return this.parsePrimary()
  }
  parsePrimary() {
    const t = this.next()
    if (!t) throw new Error('表达式不完整')
    if (t.type === 'num') return { kind: 'num', value: t.value }
    if (t.type === 'str') return { kind: 'str', value: t.value }
    if (t.type === 'ident') {
      if (this.isOp('(')) {
        this.next()
        const args = []
        if (!this.isOp(')')) {
          for (;;) {
            args.push(this.parseConditional())
            if (this.isOp(',')) { this.next(); continue }
            break
          }
        }
        this.expectOp(')')
        return { kind: 'call', name: t.value, args }
      }
      return { kind: 'var', name: t.value }
    }
    if (t.type === 'op' && t.value === '(') {
      const inner = this.parseConditional()
      this.expectOp(')')
      return inner
    }
    throw new Error(`意外的符号 ${JSON.stringify(t.value)}（位置 ${t.pos}）`)
  }
}

export function parseBillingExpr(source) {
  return new Parser(tokenize(source)).parse()
}

// ------------------------------------------------------------------ 线性表达式

function isConstForm(form) {
  return Boolean(form) && Object.keys(form.coefs).length === 0
}

function addForms(a, b, sign = 1) {
  const coefs = { ...a.coefs }
  for (const [k, v] of Object.entries(b.coefs)) coefs[k] = (coefs[k] || 0) + sign * v
  return { coefs, const: a.const + sign * b.const }
}

function scaleForm(form, factor) {
  const coefs = {}
  for (const [k, v] of Object.entries(form.coefs)) coefs[k] = v * factor
  return { coefs, const: form.const * factor }
}

/** 把表达式求成「变量系数 + 常数」；不是线性表达式（含条件/未知函数/非线性）返回 null。 */
function linearOf(node) {
  if (!node) return null
  if (node.kind === 'num') return { coefs: {}, const: node.value }
  if (node.kind === 'var') return { coefs: { [node.name]: 1 }, const: 0 }
  if (node.kind === 'unary') {
    if (node.op !== '-') return null
    const inner = linearOf(node.operand)
    return inner ? scaleForm(inner, -1) : null
  }
  if (node.kind === 'call') {
    if (node.name === 'fixed' && node.args.length === 1) {
      const inner = linearOf(node.args[0])
      return inner && isConstForm(inner) ? { coefs: {}, const: inner.const, fixed: true } : null
    }
    return null
  }
  if (node.kind === 'binary') {
    const l = linearOf(node.left)
    const r = linearOf(node.right)
    if (!l || !r) return null
    if (node.op === '+') return addForms(l, r, 1)
    if (node.op === '-') return addForms(l, r, -1)
    if (node.op === '*') {
      if (isConstForm(l)) return scaleForm(r, l.const)
      if (isConstForm(r)) return scaleForm(l, r.const)
      return null
    }
    if (node.op === '/') {
      if (isConstForm(r) && r.const !== 0) return scaleForm(l, 1 / r.const)
      return null
    }
  }
  return null
}

function containsCall(node, name) {
  if (!node || typeof node !== 'object') return false
  if (node.kind === 'call') {
    if (node.name === name) return true
    return node.args.some((arg) => containsCall(arg, name))
  }
  if (node.kind === 'cond') return containsCall(node.test, name) || containsCall(node.cons, name) || containsCall(node.alt, name)
  if (node.kind === 'binary') return containsCall(node.left, name) || containsCall(node.right, name)
  if (node.kind === 'unary') return containsCall(node.operand, name)
  return false
}

function containsTier(node) {
  if (!node || typeof node !== 'object') return false
  if (node.kind === 'call') {
    if (node.name === 'tier') return true
    return node.args.some((arg) => containsTier(arg))
  }
  if (node.kind === 'cond') return containsTier(node.test) || containsTier(node.cons) || containsTier(node.alt)
  if (node.kind === 'binary') return containsTier(node.left) || containsTier(node.right)
  if (node.kind === 'unary') return containsTier(node.operand)
  return false
}

// ------------------------------------------------------------------ tier 档位

function planFromBody(label, body) {
  const lin = linearOf(body)
  if (!lin) return { ok: false, reason: 'tier 内不是线性表达式' }
  const coefs = {}
  for (const [k, v] of Object.entries(lin.coefs)) {
    if (Math.abs(v) > 1e-12) coefs[k] = v
  }
  const tokenVars = Object.keys(coefs).filter((k) => TOKEN_VARS.has(k))
  const otherVars = Object.keys(coefs).filter((k) => !TOKEN_VARS.has(k) && k !== 'image_count')
  if (otherVars.length) return { ok: false, reason: `未知变量 ${otherVars.join('、')}` }
  if (tokenVars.length) {
    if (Math.abs(lin.const) > 1e-12) return { ok: false, reason: 'token 表达式含未知常数项' }
    if (coefs.image_count) return { ok: false, reason: 'token 表达式不支持 image_count 乘数' }
    return { ok: true, plan: { label, kind: 'token', coefs } }
  }
  if (!Number.isFinite(lin.const) || lin.const < 0) return { ok: false, reason: '固定价不是有效数字' }
  return {
    ok: true,
    plan: { label, kind: 'fixed', fixedPrice: lin.const, perImage: Boolean(coefs.image_count > 0) },
  }
}

function applyFactor(results, factorNode) {
  let isImage = false
  let scale = 1
  if (factorNode.kind === 'var' && factorNode.name === 'image_count') isImage = true
  else if (factorNode.kind === 'num') scale = factorNode.value
  else {
    const lin = linearOf(factorNode)
    if (lin && isConstForm(lin)) scale = lin.const
    else return results.map(() => ({ ok: false, reason: 'tier 外部乘数暂不支持' }))
  }
  return results.map((result) => {
    if (!result.ok) return result
    const plan = result.plan
    if (plan.kind === 'fixed') {
      return {
        ok: true,
        plan: { ...plan, fixedPrice: plan.fixedPrice * scale, perImage: plan.perImage || isImage },
      }
    }
    if (isImage) return { ok: false, reason: 'token 表达式不支持 image_count 乘数' }
    const coefs = {}
    for (const [k, v] of Object.entries(plan.coefs)) coefs[k] = v * scale
    return { ok: true, plan: { ...plan, coefs } }
  })
}

/** 递归收集 tier 档位，同时把条件路径（test ? 真 : 假）挂到每档上。 */
function analyzeNode(node, conditions) {
  if (node.kind === 'cond') {
    const truthy = analyzeNode(node.cons, [...conditions, { test: node.test, truthy: true }])
    const falsy = analyzeNode(node.alt, [...conditions, { test: node.test, truthy: false }])
    return [...truthy, ...falsy]
  }
  if (node.kind === 'call' && node.name === 'tier') {
    if (node.args.length < 2 || node.args[0].kind !== 'str') {
      return [{ ok: false, reason: 'tier 参数格式不支持' }]
    }
    const built = planFromBody(node.args[0].value, node.args[1])
    if (!built.ok) return [built]
    return [{ ok: true, plan: { ...built.plan, conditions } }]
  }
  if (node.kind === 'binary' && node.op === '*') {
    const lt = containsTier(node.left)
    const rt = containsTier(node.right)
    if (lt && !rt) return applyFactor(analyzeNode(node.left, conditions), node.right)
    if (rt && !lt) return applyFactor(analyzeNode(node.right, conditions), node.left)
  }
  if (containsTier(node)) return [{ ok: false, reason: '表达式结构暂不支持' }]
  return [{ ok: false, reason: '没有 tier(...) 计费档' }]
}

// ------------------------------------------------------------------ 条件分类 / 时间窗

function classifyTest(node) {
  if (!node) return 'unknown'
  if (node.kind === 'binary' && (node.op === '&&' || node.op === '||')) {
    const a = classifyTest(node.left)
    const b = classifyTest(node.right)
    if (a === 'unknown' || b === 'unknown') return 'unknown'
    if (a === b) return a
    return 'mixed'
  }
  if (node.kind === 'binary' && ['>=', '<=', '>', '<', '==', '!='].includes(node.op)) {
    if ((node.left.kind === 'var' && node.left.name === 'len') || (node.right.kind === 'var' && node.right.name === 'len')) {
      return 'len'
    }
    if (TIME_FUNCS.has(node.left?.name) || TIME_FUNCS.has(node.right?.name)) return 'time'
    if (containsCall(node, 'weekday') || containsCall(node, 'hour')) return 'time'
    return 'unknown'
  }
  if (containsCall(node, 'weekday') || containsCall(node, 'hour')) return 'time'
  return 'unknown'
}

function classifyConditions(conditions) {
  let kind = 'none'
  for (const cond of conditions || []) {
    const k = classifyTest(cond.test)
    if (k === 'unknown') return 'unknown'
    if (kind === 'none') kind = k
    else if (kind !== k) return 'mixed'
  }
  return kind
}

/** 把条件表达式展开成析取范式：[[atom, atom], [atom]]（OR of AND）。 */
function toDNF(node) {
  if (node.kind === 'binary' && node.op === '||') {
    return [...toDNF(node.left), ...toDNF(node.right)]
  }
  if (node.kind === 'binary' && node.op === '&&') {
    const left = toDNF(node.left)
    const right = toDNF(node.right)
    const out = []
    for (const a of left) {
      for (const b of right) {
        out.push([...a, ...b])
        if (out.length > 64) throw new Error('条件组合过多')
      }
    }
    return out
  }
  return [[node]]
}

function timeCallOf(node) {
  if (node && node.kind === 'call' && TIME_FUNCS.has(node.name) && node.args[0]?.kind === 'str') {
    return { type: node.name, timezone: node.args[0].value }
  }
  return null
}

function padHour(n) {
  return `${String(n).padStart(2, '0')}:00`
}

/** 从时间条件 AST 解析出峰时窗口；解析不了返回 null。 */
function buildPeakWindows(plan, multiplier) {
  const timeConds = (plan.conditions || []).filter(
    (c) => c.truthy === true && classifyTest(c.test) === 'time',
  )
  if (!timeConds.length) return null
  try {
    let timezone = null
    let weekdaysOnly = false
    const periods = []
    for (const cond of timeConds) {
      for (const conj of toDNF(cond.test)) {
        let start = null
        let end = null
        for (const atom of conj) {
          if (!(atom.kind === 'binary' && ['>=', '<=', '>', '<', '==', '!='].includes(atom.op))) continue
          let call = timeCallOf(atom.left)
          let op = atom.op
          let numNode = atom.right
          if (!call) {
            call = timeCallOf(atom.right)
            numNode = atom.left
            const flip = { '>=': '<=', '<=': '>=', '>': '<', '<': '>', '==': '==', '!=': '!=' }
            op = flip[op]
          }
          if (!call || numNode?.kind !== 'num') continue
          if (timezone === null) timezone = call.timezone
          else if (timezone !== call.timezone) return null
          if (call.type === 'weekday') { weekdaysOnly = true; continue }
          const n = numNode.value
          if (op === '>=') start = n
          else if (op === '>') start = n + 1
          else if (op === '<') end = n
          else if (op === '<=') end = n + 1
          else if (op === '==') { start = n; end = n + 1 }
          else return null
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 24 || start >= end) return null
        periods.push({ start: padHour(start), end: padHour(end), multiplier })
      }
    }
    if (!periods.length) return null
    const seen = new Set()
    const unique = periods.filter((p) => {
      const key = `${p.start}-${p.end}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return { timezone, weekdaysOnly, periods: unique, maxMultiplier: multiplier }
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ 档位选择

function planScore(plan) {
  if (plan.kind === 'fixed') return plan.fixedPrice
  return plan.coefs.p ?? plan.coefs.c ?? plan.coefs.cr ?? 0
}

/** 两个档位各变量系数是否同一个倍率（时间分档通常整体 ×N）。 */
function ratioBetween(low, high) {
  if (low.kind !== high.kind) return null
  if (low.kind === 'fixed') {
    if (!(low.fixedPrice > 0) || !(high.fixedPrice > 0)) return null
    return high.fixedPrice / low.fixedPrice
  }
  const keys = new Set([...Object.keys(low.coefs), ...Object.keys(high.coefs)])
  let ratio = null
  for (const key of keys) {
    const a = low.coefs[key] || 0
    const b = high.coefs[key] || 0
    if (a === 0 && b === 0) continue
    if (!(a > 0) || !(b > 0)) return null
    const r = b / a
    if (ratio === null) ratio = r
    // 站点系数是四舍五入过的（0.066667 vs 0.033334），允许 1% 误差
    else if (Math.abs(r - ratio) / ratio > 0.01) return null
  }
  return ratio
}

function chooseBasePlan(plans, kind) {
  if (plans.length === 1) return { base: plans[0], peakWindows: null, note: null }
  if (kind === 'len') {
    // 长度分档：取第一个分支（短上下文基础档）。长上下文档不建模。
    const base = plans[0]
    return { base, peakWindows: null, note: `按长度分档，取首档「${base.label || ''}」` }
  }
  if (kind === 'time') {
    const sorted = [...plans].sort((a, b) => planScore(a) - planScore(b))
    const low = sorted[0]
    const high = sorted[sorted.length - 1]
    const ratio = ratioBetween(low, high)
    if (ratio && ratio > 1) {
      const peakWindows = buildPeakWindows(high, ratio)
      return {
        base: low,
        peakWindows,
        note: peakWindows ? null : '时间分档已取低价档，峰时窗口无法解析',
      }
    }
    return { base: low, peakWindows: null, note: '时间分档已取低价档，峰时倍率不一致无法建模' }
  }
  return { base: plans[0], peakWindows: null, note: null }
}

/**
 * 解析并汇总一条 billing_expr。
 * @returns {{ok:true, billingMode:'token'|'image'|'per_request', unitPrices?:object, fixedPrice?:number, perImage?:boolean, peakWindows?:object|null, note?:string|null, label?:string|null}
 *   | {ok:false, reason:string}}
 */
export function summarizeBillingExpr(source) {
  let ast
  try {
    ast = parseBillingExpr(source)
  } catch (error) {
    return { ok: false, reason: `表达式解析失败：${error.message}` }
  }
  const results = analyzeNode(ast, [])
  const bad = results.find((r) => !r.ok)
  if (bad) return { ok: false, reason: bad.reason }
  const plans = results.map((r) => r.plan)
  if (!plans.length) return { ok: false, reason: '没有 tier(...) 计费档' }
  const kind = classifyConditions(plans[0].conditions)
  if (kind === 'unknown' || kind === 'mixed') return { ok: false, reason: '条件表达式无法静态判断' }
  const { base, peakWindows, note } = chooseBasePlan(plans, kind)
  if (base.kind === 'token') {
    const coefs = base.coefs
    const input = coefs.p ?? null
    const output = coefs.c ?? null
    if (input === null && output === null) return { ok: false, reason: '表达式没有 token 单价' }
    return {
      ok: true,
      billingMode: 'token',
      unitPrices: {
        input,
        output,
        cacheRead: coefs.cr ?? null,
        cacheWrite: coefs.cc ?? null,
      },
      peakWindows,
      note,
      label: base.label || null,
    }
  }
  if (!(base.fixedPrice > 0)) return { ok: false, reason: '固定价无效' }
  return {
    ok: true,
    billingMode: base.perImage ? 'image' : 'per_request',
    fixedPrice: base.fixedPrice,
    perImage: Boolean(base.perImage),
    peakWindows: null,
    note,
    label: base.label || null,
  }
}

// ------------------------------------------------------------------ 整张价目表

/** 是否是新版数组结构（顶层 data 为数组 + 顶层 group_ratio）。 */
export function isNewApiPricingPayload(payload) {
  const data = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null
  if (!Array.isArray(data)) return false
  return data.some((row) => row && typeof row === 'object' && typeof row.model_name === 'string')
}

function round6(value) {
  if (!Number.isFinite(value)) return null
  return Math.round(value * 1e6) / 1e6
}

/**
 * 把新版 /api/pricing 转成 fetchProviderPricing 的统一结构。
 *
 * 输出约定（与 channels / plaza 保持一致）：
 *   - token 条目的 inPrice/outPrice/cacheReadPrice/cacheWritePrice 是**原价**
 *     （未乘分组倍率），由 applySitePricing 乘 rate
 *   - 按次/按张条目的 callPrice 是**已乘分组倍率**的成交价（applySitePricing 不再乘）
 */
export function buildNewApiPricing(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  const groupRatioRaw = payload?.group_ratio ?? payload?.groupRatio ?? {}
  const groupRatio = {}
  for (const [name, rate] of Object.entries(groupRatioRaw && typeof groupRatioRaw === 'object' ? groupRatioRaw : {})) {
    const value = Number(rate)
    if (name && Number.isFinite(value)) groupRatio[String(name)] = value
  }
  const groups = Object.entries(groupRatio).map(([name, rate]) => ({ name, rate }))
  const groupNames = groups.map((g) => g.name)
  const byGroup = []
  const unsupported = []

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const name = String(row.model_name || '').trim()
    if (!name) continue
    const enabled = Array.isArray(row.enable_groups)
      ? row.enable_groups.map((g) => String(g || '').trim()).filter(Boolean)
      : []
    const targets = enabled.length ? enabled : groupNames
    for (const group of targets) {
      const rate = Number.isFinite(groupRatio[group]) ? groupRatio[group] : null
      const override = row.group_billing_expr && typeof row.group_billing_expr === 'object'
        ? row.group_billing_expr[group]
        : null
      const exprRaw = typeof override === 'string' && override.trim() ? override : row.billing_expr
      const hasExpr = typeof exprRaw === 'string' && exprRaw.trim() !== ''
      let entry = null
      if (row.billing_mode === 'tiered_expr' || hasExpr) {
        if (!hasExpr) {
          unsupported.push({ name, group, expr: '', reason: '缺少 billing_expr' })
          continue
        }
        const summary = summarizeBillingExpr(exprRaw)
        if (!summary.ok) {
          unsupported.push({ name, group, expr: String(exprRaw).slice(0, 160), reason: summary.reason })
          continue
        }
        if (summary.billingMode === 'token') {
          const u = summary.unitPrices
          entry = {
            name,
            group,
            rate,
            inPrice: u.input === null ? null : round6(u.input),
            outPrice: u.output === null ? null : round6(u.output),
            cacheReadPrice: u.cacheRead === null ? null : round6(u.cacheRead),
            cacheWritePrice: u.cacheWrite === null ? null : round6(u.cacheWrite),
            billingMode: 'token',
            peakWindows: summary.peakWindows || null,
            officialIn: null,
            officialOut: null,
          }
        } else {
          entry = {
            name,
            group,
            rate,
            inPrice: null,
            outPrice: null,
            billingMode: summary.billingMode,
            callPrice: round6(summary.fixedPrice * (rate ?? 1)),
            officialIn: null,
            officialOut: null,
          }
        }
      } else if (Number(row.quota_type) === 1 || Number(row.model_price) > 0) {
        const price = Number(row.model_price)
        if (!Number.isFinite(price) || price <= 0) {
          unsupported.push({ name, group, expr: '', reason: '按次价格无效' })
          continue
        }
        entry = {
          name,
          group,
          rate,
          inPrice: null,
          outPrice: null,
          billingMode: 'per_request',
          callPrice: round6(price * (rate ?? 1)),
          officialIn: null,
          officialOut: null,
        }
      } else {
        const ratio = Number(row.model_ratio)
        if (!Number.isFinite(ratio) || ratio < 0) {
          unsupported.push({ name, group, expr: '', reason: '缺少可用价格字段' })
          continue
        }
        const input = round6(2 * ratio)
        const completion = Number(row.completion_ratio)
        const cacheRatio = Number(row.cache_ratio)
        const createRatio = Number(row.create_cache_ratio)
        entry = {
          name,
          group,
          rate,
          inPrice: input,
          outPrice: Number.isFinite(completion) && completion >= 0 ? round6(input * completion) : null,
          cacheReadPrice: Number.isFinite(cacheRatio) && cacheRatio > 0 ? round6(input * cacheRatio) : null,
          cacheWritePrice: Number.isFinite(createRatio) && createRatio > 0 ? round6(input * createRatio) : null,
          billingMode: 'token',
          officialIn: null,
          officialOut: null,
        }
      }
      if (entry) byGroup.push(entry)
    }
  }

  // byModel：每个模型一条，同模型跨分组取「出现次数最多的价」（与 flattenPlaza 同口径）
  const buckets = new Map()
  for (const entry of byGroup) {
    const key = normalizeModelKey(entry.name)
    if (!key) continue
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(entry)
  }
  const byModel = new Map()
  for (const [key, list] of buckets) {
    const tally = new Map()
    for (const entry of list) {
      const sig = `${entry.billingMode}|${entry.inPrice}|${entry.outPrice}|${entry.callPrice}`
      const row = tally.get(sig) || { entry, count: 0 }
      row.count += 1
      tally.set(sig, row)
    }
    let best = list[0]
    let bestCount = 0
    for (const { entry, count } of tally.values()) {
      if (count > bestCount) { best = entry; bestCount = count }
    }
    byModel.set(key, best)
  }

  return {
    groups,
    models: [...byModel.values()],
    byGroup,
    source: 'new-api-pricing',
    catalog: false,
    unsupported,
    raw: payload,
  }
}
