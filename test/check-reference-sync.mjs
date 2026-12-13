/**
 * 官方参考价自动同步（OpenRouter）自检。
 *
 * 钉死：
 *   1. 每 token 美元 → 每百万 token 的换算；
 *   2. 写入币种必须是 RUSD（真实美元），不是站内 1:1 的 USD；
 *   3. 只补空缺，已有条目（手填/内置 CNY/站内导入）一律不覆盖；
 *   4. 冒号变体（:batch/:free）、图片输出、纯按次价都不进参考价表。
 *
 * 用法：node test/check-reference-sync.mjs
 */
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.MANAGE_API_HOME = await mkdtemp(join(tmpdir(), 'mapi-ref-sync-'))

const { priceMapFromOpenRouter, syncReferenceBenchmarks } = await import('../core/pricing/reference-sync.js')

let failed = 0
const ok = (cond, msg) => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}`)
  }
}

const openRouterPayload = {
  data: [
    {
      id: 'openai/gpt-test',
      name: 'GPT Test',
      pricing: { prompt: '0.0000025', completion: '0.00001' },
      architecture: { output_modalities: ['text'] },
    },
    {
      id: 'openai/gpt-test:batch',
      name: 'GPT Test Batch',
      pricing: { prompt: '0.000001', completion: '0.000004' },
      architecture: { output_modalities: ['text'] },
    },
    {
      id: 'openai/gpt-test:free',
      name: 'GPT Test Free',
      pricing: { prompt: '0', completion: '0' },
      architecture: { output_modalities: ['text'] },
    },
    {
      id: 'x/image-test',
      name: 'Image Test',
      pricing: { prompt: '0.000001', completion: '0.000002' },
      architecture: { output_modalities: ['image'] },
    },
    {
      id: 'x/per-request-test',
      name: 'Per Request Test',
      pricing: { prompt: '0', completion: '0', request: '0.02' },
    },
  ],
}

const fetchImpl = async () => ({ ok: true, json: async () => openRouterPayload })

try {
  console.log('[1] 解析 OpenRouter')
  {
    const map = priceMapFromOpenRouter(openRouterPayload.data)
    const hit = map.get('gpt-test')
    ok(Boolean(hit), '标准模型能解析')
    ok(hit && hit.in === 2.5 && hit.out === 10, `每 token ×1e6 = 2.5 / 10（实际 ${hit?.in} / ${hit?.out}）`)
    ok(!map.has('gpt-test-batch') && (!hit || hit.id === 'openai/gpt-test'), '冒号变体不进表（也不抢标准条目）')
    ok(!map.has('image-test'), '图片输出模型跳过')
    ok(!map.has('per-request-test'), '只有按次价的模型跳过')
  }

  console.log('[2] 只补空缺、币种 RUSD')
  {
    const file = join(process.env.MANAGE_API_HOME, 'benchmark.json')
    await writeFile(
      file,
      JSON.stringify(
        {
          'manual-model': { display: 'Manual', in: 1, out: 2, currency: 'USD', source: 'manual' },
          'cn-model': { display: 'CN', in: 9, out: 27, currency: 'CNY', source: 'reference:cn-model' },
        },
        null,
        2,
      ),
    )
    const result = await syncReferenceBenchmarks(
      ['gpt-test', 'gpt-test-20260101', 'manual-model', 'cn-model', 'not-in-openrouter'],
      { fetchImpl },
    )
    const table = JSON.parse(await readFile(file, 'utf8'))
    const added = table['gpt-test']
    ok(added && added.currency === 'RUSD', `新模型写入 RUSD（实际 ${added?.currency}）`)
    ok(added && added.in === 2.5 && added.out === 10, '价格换算正确')
    ok(added && String(added.source).startsWith('reference:openrouter'), '来源标成 reference:openrouter')
    ok(table['gpt-test-20260101'] === undefined, '日期尾巴写法归一到同一个模型，不重复写')
    ok(table['manual-model'].source === 'manual' && table['manual-model'].in === 1, '手填条目不被覆盖')
    ok(table['cn-model'].currency === 'CNY' && table['cn-model'].in === 9, '内置人民币官方价不被美元价覆盖')
    ok(result.added.includes('gpt-test'), `结果里 added 含 gpt-test（实际 ${JSON.stringify(result.added)}）`)
    ok(result.skipped.includes('manual-model') && result.skipped.includes('cn-model'), '已有条目进 skipped')
  }

  console.log('[3] 重复同步是幂等的')
  {
    const result = await syncReferenceBenchmarks(['gpt-test'], { fetchImpl })
    ok(result.added.length === 0, '第二次同步不再新增')
  }
} catch (error) {
  failed += 1
  console.error('  ✗ 测试中途抛错：', error)
} finally {
  await rm(process.env.MANAGE_API_HOME, { recursive: true, force: true })
}

console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
