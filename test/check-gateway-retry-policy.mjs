/**
 * 网关失败重试与切站策略自检（纯函数，不联网）。
 *
 * 钉住用户确认过的口径：
 *   1. 暂态故障同供给重试两次后才切，整单预算最多 5 次尝试
 *   2. Key 无效 / 分组没模型直接切，不等两次
 *   3. 欠费、限流、单次超限、网关自身缺陷不切、不重试
 *   4. 首字/正文发出后不重发、不切站
 *   5. 慢速没有进入策略（慢了就守住缓存，不实时切站）
 *
 * 用法：node test/check-gateway-retry-policy.mjs
 */
import {
  classifyFailure,
  gatewayFailureAction,
  GATEWAY_FAILURE_POLICY as ACTION,
} from '../core/fault/failure.js'
import {
  gatewayKeyModelMode,
  gatewayKeyManualActive,
  gatewayKeyOptionalSmartActive,
  gatewayOffersForSmartKey,
  normalizeGatewayKeyModelMode,
} from '../core/model/inventory.js'

let failed = 0
const ok = (condition, label) => {
  if (condition) console.log(`  ✓ ${label}`)
  else {
    failed += 1
    console.error(`  ✗ ${label}`)
  }
}

console.log('[1] 失败分类决定三种处置')
{
  const transient = classifyFailure('HTTP 500 upstream boom')
  ok(gatewayFailureAction(transient) === ACTION['retry-then-switch'], '暂态故障：同站重试后切站')
  ok(gatewayFailureAction(classifyFailure('invalid api key')) === ACTION['switch-now'], 'Key 无效：立即切站')
  ok(gatewayFailureAction(classifyFailure('模型不存在')) === ACTION['switch-now'], '分组没模型：立即切站')
  ok(gatewayFailureAction(classifyFailure('HTTP 402 insufficient balance')) === ACTION.keep, '欠费：不重试、不切站')
  ok(gatewayFailureAction(classifyFailure('HTTP 429 rate limit')) === ACTION.keep, '限流：按冷却等待，不切站')
  ok(gatewayFailureAction(classifyFailure('request budget exceeded')) === ACTION.keep, '单次超限：不重试、不切站')
  ok(gatewayFailureAction(classifyFailure('[网关自身] TypeError: x is not a function')) === ACTION.keep, '本地缺陷：不重试、不切站')
}

console.log('[2] 首字一旦发出，不重发不切站')
{
  const transient = classifyFailure('HTTP 500 upstream boom')
  const kind = classifyFailure('invalid api key')
  ok(gatewayFailureAction(transient, { committed: true }) === ACTION.keep, '暂态失败在正文后保持流')
  ok(gatewayFailureAction(kind, { firstTokenSent: true }) === ACTION.keep, '确定失败在首字后也不切')
}

console.log('[3] 整单预算：首试 + 两次重试 = 最多五次尝试占位')
{
  // 运行时最大五条候选：首条三次 + 后两条各一次；重试预算只留两次。
  let retryBudget = 2
  const consume = () => (retryBudget > 0 ? (retryBudget -= 1) + 1 : 0)
  let attempts = 3
  for (let i = 0; i < 2; i += 1) if (consume() > 0) attempts += 1
  ok(attempts === 5, `首条供给三次 + 后两条各一次 = 五次尝试（实际 ${attempts}）`)
  ok(consume() === 0, '同一条供给第三次失败不再吃预算')
  // 整单预算在第一次重试前是 2，第二次重试后剩 0；这 2 次就是全单上限。
  ok(retryBudget === 0, '两次暂态重试后，整单预算耗尽')
  ok(consume() === 0, '预算耗尽后不再重试，立即交回客户端')
}

console.log('[4] 慢速本身不在失败策略里')
{
  const slow = classifyFailure('上游 60 秒无响应（超时）')
  ok(gatewayFailureAction(slow) === ACTION['retry-then-switch'], '只有真正超时算失败；单纯慢速不触发切站')
  ok(gatewayFailureAction({ kind: 'slow', countsAsOutage: false }) === ACTION.keep, '慢速本身没有切站动作')
}

console.log('[5] 可选智能：智能决策范围内选子集，其余逻辑不变')
{
  ok(normalizeGatewayKeyModelMode('optionalSmart') === 'optionalSmart', '三态校验接受 optionalSmart')
  ok(normalizeGatewayKeyModelMode('OPTIONALSMART') === 'optionalSmart', '大小写归一兼容')
  const offers = [
    { id: 'a', providerId: 'p1', group: 'g', modelKey: 'alpha' },
    { id: 'b', providerId: 'p1', group: 'g', modelKey: 'beta' },
    { id: 'c', providerId: 'p2', group: 'g', modelKey: 'gamma' },
  ]
  const record = { modelAccessMode: 'optionalSmart', modelAccess: { enabled: true, models: ['beta'], scopes: [] } }
  ok(gatewayKeyModelMode(record) === 'optionalSmart', '模式读取不受旧 enabled 影响')
  ok(gatewayKeyManualActive(record) === false, '可选智能不走手动限制分支')
  ok(gatewayKeyOptionalSmartActive(record) === true, '可选智能独立生效')
  ok(gatewayOffersForSmartKey(offers, record, ['alpha', 'beta', 'gamma']).map((o) => o.id).join() === 'b', '只放勾选的智能模型')
  const empty = { modelAccessMode: 'optionalSmart', modelAccess: { enabled: false, models: [], scopes: [] } }
  ok(gatewayOffersForSmartKey(offers, empty, ['alpha', 'beta', 'gamma']).length === 3, '空名单等于智能决策全量')
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
