/**
 * 指纹 / 推理题自检（纯函数，不联网）：
 *   1. 每次生成的指纹码和算式都随机，不再有可背的固定答案
 *   2. 全量题带 3 道有唯一答案的短题，答案与题目自洽
 *   3. 同一次生成里 fp/calc/q1/q2/q3 都能从提示词复算出来（mock 与站点看到的是同一份）
 *
 * 用法：node test/check-probe-reasoning.mjs
 */
import { buildProbeTask } from '../core/probe/probe.js'

let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}${extra ? `  ← ${extra}` : ''}`)
  }
}

console.log('[1] 指纹题：随机、可复算')
{
  const a = buildProbeTask()
  const b = buildProbeTask()
  ok(a.prompt !== b.prompt, '两次生成的提示词不同（不会背固定答案）')
  ok(!a.prompt.includes('7Q2K'), '不再包含旧的固定指纹码 7Q2K')
  const fp = a.prompt.match(/"fp":"([A-Z0-9]{4})"/)
  ok(Boolean(fp) && fp[1] === a.answers.fp, `提示词里的指纹码与答案一致（${a.answers.fp}）`)
  const calc = a.prompt.match(/"calc":(\d+)\+(\d+)/)
  ok(Boolean(calc) && Number(calc[1]) + Number(calc[2]) === a.answers.calc,
    `提示词里的算式等于答案（${calc ? `${calc[1]}+${calc[2]}=${a.answers.calc}` : '解析失败'}）`)
  ok(a.withReasoning === false, '默认不带推理题（Lite 形态）')
}

console.log('[2] 全量题：3 道推理题，答案自洽')
{
  const t = buildProbeTask({ withReasoning: true })
  ok(t.withReasoning === true && t.reasoningTotal === undefined, 'withReasoning 标记为真')
  ok(Number.isInteger(t.answers.q1) && t.answers.q1 > 0, `q1 是正整数（${t.answers.q1}）`)
  ok(Number.isInteger(t.answers.q2) && t.answers.q2 >= 10, `q2 是两位数以上（${t.answers.q2}）`)
  ok(typeof t.answers.q3 === 'string' && t.answers.q3.length === 4, `q3 是 4 字母反转（${t.answers.q3}）`)
  const q1 = t.prompt.match(/q1=(\d+)\*(\d+)/)
  ok(Boolean(q1) && Number(q1[1]) * Number(q1[2]) === t.answers.q1, 'q1 乘积可从提示词复算')
  const q2 = t.prompt.match(/q2=max\((\d+), (\d+), (\d+)\)/)
  ok(Boolean(q2) && Math.max(Number(q2[1]), Number(q2[2]), Number(q2[3])) === t.answers.q2, 'q2 最大值可从提示词复算')
  const q3 = t.prompt.match(/q3=reverse\("([a-z]+)"\)/)
  ok(Boolean(q3) && q3[1].split('').reverse().join('') === t.answers.q3, 'q3 反转结果与答案一致')
  ok(t.prompt.includes('Output exactly this shape'), '提示词明确要求单个 JSON 对象')
}

console.log('[3] 注入 rng 时结果可复现（测试与排查用）')
{
  let seed = 42
  const rng = () => {
    seed = (seed * 110245 + 12345) % 2147483648
    return seed / 2147483648
  }
  let seed2 = 42
  const rng2 = () => {
    seed2 = (seed2 * 110245 + 12345) % 2147483648
    return seed2 / 2147483648
  }
  const a = buildProbeTask({ withReasoning: true, rng })
  const b = buildProbeTask({ withReasoning: true, rng: rng2 })
  ok(JSON.stringify(a.answers) === JSON.stringify(b.answers), '同一 rng 序列生成同一份题')
}

console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
