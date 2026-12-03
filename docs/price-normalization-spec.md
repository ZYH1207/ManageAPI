# 价格归一规则 v2（读取侧，唯一口径）

> 坐标系只有一个：**人民币 / 百万 token / 峰价**。比价、看倍率、路由三件事都用这一套数字。
> 实现：`core/price-normalize.js`　验收：`.test/check-price-normalize.mjs`（五张真实截图当 fixture，13 条断言）
> 关系：`docs/normalized-ratio-plan.md` 解决**出口**（倍率怎么落回 offer），本文解决**入口**（页面怎么读）。两者不重叠。
>
> v2 与 v1 的差别：v1 靠「反推锚点去猜币种和峰谷」，v2 改成 **R1~R12 的确定性契约** —
> 只信实付、一个分组一个购汇成本、峰谷只听站点声明、倍率纯派生。
> **R1~R8 是用户定的口径，R9~R12 是实测反例逼出来的补丁**（每条都在下面标了是哪一页逼出来的）。

---

## 1 契约（12 条）

| # | 规则 | 一句话 | 反例来源 |
|---|---|---|---|
| R1 | 只认实付 | 行内有实付就以实付为准；官方价、base×rate 不参与算价，只做旁证 | 全五页 |
| R2 | 一个分组一个购汇成本 | `元/Mtok = 实付数字 × billingUnitCny`（默认 1）。它是「你为页面上 1 单位数字实际付多少人民币」，**不是汇率** | 秋、inai |
| R3 | 峰谷只从站点声明来 | 行级 `basis` 标签 / 模型级 `timePricing.periods`；都没有 = 单一价。**绝不用基准价反推** | 秋（用峰价算的站） |
| R4 | 倍率是派生量 | `ratio = 元/Mtok ÷ 基准价(同档)`；站点 `siteRate` 只做对照，差 >20% 标「自述与实付不符」 | codexpert |
| R5 | 官方价只当旁证 | 官方价 ÷ 基准价落在 [0.05, 20] 才提示，超出直接忽略 | codexpert `$3/$9` |
| R6 | 自洽校验只标黄 | `|实付 − base×rate|/实付 ≤ 5%`；实付=0 是免费；实付缺失但有 rate → 只用倍率，不编单价 | — |
| R7 | 可信度分层 | 探针实测 > 广场实付 > 手填 > base×rate；同格多价取最高可信度 | 同模型多行 |
| R8 | 比较口径固定 | 元/Mtok，峰对峰、谷对谷；缺基准价只显示单价、不算倍率、不参与「最便宜」 | qwen 等无基准模型 |
| **R9** | **R3 管判定，不管换算** | 谷价行要参与峰对峰，仍需换算因子：站点声明了 `multiplier` 就用它的，没声明才借基准价谷峰比并标 `peakAssumed` | inai（0.06 谷价行） |
| **R10** | **单位要双向守** | 若 `ratio < siteRate/2`（比自述还便宜一半以上）→ `unit-implausible`，**该行禁止参与排序**，并反推「unit 应该是多少」 | 凌风（唯一会亏钱的一类） |
| **R11** | **量纲与第三维同口径** | `per_1k→per_1M` 的 ×1000 与 `billingUnitCny` 是两件事，不能合并；缓存读写必须与 in/out 同 unit、同 basis；按次计费不进 token 比较 | inai 缓存价同步翻倍 |
| **R12** | **同模型先合并再排序** | 同一模型的谷/峰行合并成一档；不合并的话 0.06 那行永远排第一而峰段实扣 0.12 | inai（纯亏） |

---

## 2 三条补丁的来历（为什么 R1~R8 不能直接上线）

### 2.1 R10：R2 的默认值是单向的，只会在「看起来更便宜」的方向出错

R2 说默认 `billingUnitCny = 1`。这个默认对秋、inai 都对，但对**真按美元标价**的站会把价格读成便宜 7.2 倍：

| 站 | 实付 | 自述 | 按 unit=1 读 | 后果 |
|---|---|---|---|---|
| 凌风 | 0.015 | 0.05x | **0.0075（0.75%）** | 比自述便宜 6.7 倍 → 全量路由过去 → 实际按 5% 计费 |

危险在于：**错的方向永远朝「更便宜」**。所以 R6 那种「只标黄」不够——黄条拦不住排序。R10 把它升级成 error + 排序禁用。

**但不必为此做探针。** 页面自己就能把这个数推出来（见 §2.5）：凌风那页只要问一句「7.2 还是 1 能让自述倍率站得住」，答案唯一。探针只在「页面自相矛盾、推不出唯一解」时才需要。

### 2.2 R9：R3 禁止「用基准价判定峰谷」，但换算仍需要一个因子

inai 的 0.06 行没标时段。按 R3 只能是「单一价 0.06」，于是它的倍率算成 **3%**——比同一页明写峰时的 0.12 行（6%）便宜一倍。这不是「更便宜的供给」，是**同一档的谷价**。

判定和换算是两件事：**判定必须有站点声明**（R3），**换算可以借假设但要标出来**（R9）。借基准价的 0.5 谷峰比是安全的，因为：
- 基准价 2× 是个客观事实（DeepSeek 官方就是半价谷时）；
- 借错了只影响「谷→峰」的展示，`peakAssumed` 会明说；
- 若站点自己声明了 3× 峰（测试里那个 `periods: [{multiplier:3}]`），就用它的 3，绝不套 2。

### 2.3 R6 的公式对谷价行必然误报，得收窄

`|实付 − base×rate|/实付` 在 inai 峰价行上：`|0.12 − 2×0.12| / 0.12 = 100%`，直接红。原因是**站点的 rate 乘在谷价锚点上，而 base 是峰价**。

修法不是放宽阈值，而是先排除「2 的幂」这一种合理解释：`ratio/siteRate ≈ 2` 或 `≈ 0.5` → 判定为「锚点用了另一档」，severity 降为 info，不计入矛盾。实测结果：
- codexpert flash：1.5×（不是 2 的幂）→ 真报警 ✓
- inai 峰价行：0.5× → 降级为「锚点用谷价」的信息 ✓
- 秋、XAI：1.0× → 不报 ✓

### 2.4 R5 的区间要配一个「差不多就别啰嗦」的死区

`官方价 ÷ 基准价` 落在 [0.05, 20] 就提示，会让 XAI（`2/2 = 1.0`）也弹一条。加 `|ln(gap)| > 0.1` 死区：**同一量级就闭嘴**，只在真的对不上时才提示。codexpert 的 `3/2 = 1.5` 仍然会被提示出来——它就是 flash 锚点自造的证据。

---

## 2.5 不探针怎么定 unit：推断 + 手填，探针降为可选

四级来源，优先级从高到低：

| 来源 | 怎么来 | 性质 | 用途 |
|---|---|---|---|
| `probe` | 发一次请求读账单差 | 实测 | 覆盖一切，**包括人手填错的** |
| `manual` / `recharge` | 人看充值页填「充 ¥X 得 $Y」 | 事实 | 与实测同级，**最推荐** |
| `inferred` | 算法从页面反推（见下） | 推断 | 参与排序，标 `unit-inferred` |
| `default` | 都推不出 → 1 | 假设 | 只显示价格，不进排序（R7） |

推断的原理一句话：**徽标是相对它自己那列官方价算的**，所以必然

```
paid × unit ≈ 基准价(峰) × siteRate
paid × unit ≈ 基准价(谷) × siteRate      ← 站点拿谷价当锚点，此时 paid 正好一半
```

把 unit 当未知数，候选只有 `{1, fx}`，问「哪个能让更多行同时落在这两个等式之一上」（容差 15%）。

实测五页：

| 站 | `unit=1` 得分 | `unit=7.2` 得分 | 判定 |
|---|---|---|---|
| 秋 | 2/2 | 0/2 | **1** |
| 凌风 | 0/1 | 1/1 | **7.2** |
| inai | 2/2 | 0/2 | **1** |
| XAI | 1/1 | 0/1 | **1** |
| codexpert | 0/1 | 0/1 | 推不出 → 默认 1 + `unit-unverified` |

codexpert 推不出来是对的：它的 flash 锚点自己写成 3（真值 2），1.5× 的偏差不属于任何一档，算法应该拒绝而不是硬猜。

**边界要说清**：这是用「站点徽标不至于离谱」这个先验在消歧。真·亏本甩卖的站会被读成「贵站」，所以推断只标 `inferred`、绝不冒充 `manual`；人有充值页可看时，手填永远优先。

手填的 UX 别让人填 7.2 这种抽象数，只问一句：**「你充 100 块，账户里显示多少额度？」**

- 显示 100（人民币）→ unit = 1
- 显示 13.9（美元）→ unit = 7.2
- 显示 100 但按美元计费 → 也是 1（1 元买 1 美元额度）

顺带：one-api / new-api 系站点可以直接读 `used_quota`（整数，`500000 quota = $1`）配充值比，那是精确值，连页面推断都省了。

---

## 3 五页在新口径下的结果

| 站 | 标称 | 归一后倍率（峰） | 诊断 | 能不能排序 |
|---|---|---|---|---|
| 秋 | 0.065x | **0.065** | `single-price`（没声明峰谷）、`unit-unverified` | 能 |
| 凌风 | 0.05x | **0.054**（自动推断出 unit=7.2） | `unit-inferred`（若人手填成 1 则 `unit-implausible`） | 能 |
| inai | 0.06x / 0.12x | **0.06 / 0.06**（合并成一档，峰 0.12、谷 0.06） | `time-tiered` | 能（按峰价） |
| XAI | 0.08x | **0.08** | `single-price` + 探针证实 → 无黄无红 | 能 |
| codexpert | 0.1x / 0.05x | **0.15 / 0.075** | `rate-mismatch-optimistic`（1.5×）、`official-gap` | 能，但会显示「自述少报」 |

五个站只有 XAI 一页干净，但**错了也能算对**——这就是归一层的价值：不指望站点诚实，只要求错误类型可判定。

---

## 4 代码映射

### 4.1 本模块（`core/price-normalize.js`）

```js
// 四级来源：probe > manual/recharge > inferred > default(1)
normalizePage({ rows, reference, billingUnitCny = null, unitSource = null, fx = 7.2, probe = null })
// → { billingUnitCny, unitSource, unitVerified, unitConfidence,
//     inference, probe, rows[], models[], diagnostics[] }

inferBillingUnit({ rows, reference, fx })   // → { unit, confidence, scores, votes, usable, tied }

blendedCnyPerMtok(quote, { inputWeight = 0.25, cacheHitRate = 0 })
rankModels(models, { inputWeight, cacheHitRate, basis: 'peak' | 'offpeak' })
explainQuote(row)   // 一行日志/界面对话

// 落价之后的只读体检：一次只看一个 offer（它拿不到同组的其它行），
// 所以推断只当「建议值」，不当结论。返回 null 表示体检自己出错了
auditOfferPricing({ modelKey, pageIn, pageOut, officialIn, officialOut,
                    siteRate, bench, timePricing, perCall,
                    declaredCurrency, fx, billingUnitCny })
// → { unit, unitSource, unitVerified, suggestedUnit, declaredCurrency,
//     ratio, ratioOut, rateMismatch, basis, codes[], at }
```

行输入（`rows[]`）的关键字段：

| 字段 | 含义 | 对应规则 |
|---|---|---|
| `paid: {in,out,cacheRead,cacheWrite}` | 页面实付数字 | R1 |
| `siteRate` | 站点自述倍率（徽标上的 0.065x） | R4 对照 |
| `official: {in,out}` | 站点「官方价」列 | R5 旁证 |
| `basis: 'peak' \| 'offpeak'` | 行级时段声明 | R3 |
| `timePricing.periods[]` | 模型级分时（`{basis,multiplier,window}`） | R3 / R9 |
| `unit: 'per_1k'` | 量纲 | R11 |
| `perCall` | 按次计费 | R11 |
| `source: 'probe'\|'plaza'\|'manual'` | 可信度 | R7 |

诊断码：`unit-implausible`(error) / `rate-mismatch-optimistic` / `rate-mismatch-conservative` / `shape-mismatch` / `source-conflict` / `no-reference` / `unit-unverified` / `single-price` / `time-tiered` / `official-gap` / `self-inconsistent` / `base-rate-derived` / `per-call` / `free` / `no-price`。

### 4.2 要改的既有文件

| 位置 | 现状 | 按 R1~R12 应改成 |
|---|---|---|
| `core/peak.js` `peakBasisOf` | 拿 `siteBase` 跟官方峰/谷价比对来**推断** basis（`:146` 起） | R3：auto 推断只做诊断，`peakBasis` 只认 `peakBasisSource==='manual'` + 站点声明。这一步会顺手清掉「34 条被锁死」的老账 |
| `core/currency.js` / `core/currency-reconcile.js` | 用「手填价 ≈ 基准价×倍率」投票猜币种 | R2：币种判定的角色被 `billingUnitCny` 取代，投票降级为「没探针时的初值」。**探针优先** |
| `core/inventory.js:1186-1194` | `pricingMode==='ratio'` 分支不写 `ratioIn` | R4：ratio 必须是派生量，任何分支都要落 `ratioIn/ratioOut` |
| `core/inventory.js:1010` | `scaleTo` 用 `siteRatio` 缩放缓存价 | R11：缓存价必须与 in/out 同 basis，峰行缩放要用峰因子，不是 siteRatio |
| `core/pricing.js` `offerCost` | 归一为 USD/Mtok 排序 | 建议内部统一 CNY（R8），USD 只在展示层换算，免得吃汇率噪声 |
| `docs/normalized-ratio-plan.md` | 出口方案未落地 | R4/R7 的输出侧实现，`priceSource` 直接用这里的 `source` 枚举 |

### 4.3 接线（2026-12-03 已落地：只读，不改价）

| 位置 | 改了什么 | 为什么这么做 |
|---|---|---|
| `core/inventory.js` `applySitePricing` 的 `site-base` 分支 | 落完价后 `try { offer.priceAudit = auditOfferPricing({...}) } catch { offer.priceAudit = null }` | 这里是唯一落价口，挂在这儿不会漏；`try/catch` 保证体检失败不拖累落价。传的 `pageIn/pageOut` 是 `unitIn/unitOut`（原价 × 分组倍率），不是 `sitePrice.inPrice`——R4 等式两边必须是同一档的**成交价** |
| `daemon/server.js` `siteUnitOf(provider)` | 新增；`provider.billingUnitCny` 有值就返回它，否则 `null`（= 按标价币种的市场汇率） | **不是汇率**。站点写 `$` 时数字是「额度」，1 额度值多少钱是成本侧的事；把它塞进 `deriveQuote` 的 `fx` 会算反方向——人民币标价的站会变成「除以 unit」而不是「乘 1」。所以它只作为成本乘数交给 `core/pricing.js` |
| `daemon/server.js` 4 个 `applyPricingRow` 调用点 + `applyPricingRow` 参数 | 传 `billingUnitCny: siteUnitOf(provider)`；`applyPricingRow` 落完价写 `offer.billingUnitCny`（`null` 时 `delete`，避免改了单位还留旧值） | 落给 offer 自己，`offerCost` 才算得进去；offer 是比价的数据单位，站点级字段跟着行走到哪儿都不会丢 |
| `core/pricing.js` `offerCost` | `unit = offer.billingUnitCny > 0 ? 它 : (标价币种 CNY ? 1 : fx)`；`toUsd = price × mult × unit ÷ fx`、`toCnyPrice = price × mult × unit`、按次计费同样走 `unit` | 一条式子同时容纳两种站：人民币标价（unit 1，仅折汇率）、美元标价（unit 缺省 = fx，结果就是标价本身）。**没填的站逐字节等价**，填了才降一个汇率 |
| `core/inventory.js` `updateProvider` | 新增 `patch.billingUnitCny`（`null`/空串/≤0 → 清空） | 逐字段 allowlist 的白名单必须显式加，否则 PATCH 会被静默丢弃 |
| `daemon/server.js` `buildState` provider 投影 | 新增 `billingUnitCny` | 前端要能显示/编辑；`offers` 走的是原始 offer 对象，`priceAudit` 自动带到页面 |

**没做的事（故意）**：没有改 `core/peak.js`、没有改 `core/currency.js`、没有让 `priceAudit` 参与任何排序或落价。理由见 §5 第 1 步——先看一周真实分布，再决定要不要让它有后果。

---

## 5 落地顺序

1. ~~**只读**（零风险）~~ **已完成**：`auditOfferPricing` 已挂在 `applySitePricing` 上，结论写进 `offer.priceAudit`，不参与任何价格计算。跑一周，看 `unit-implausible` / `rate-mismatch` / `currency-suspect` 的真实分布。
2. ~~**unit 落地（不依赖探针）**~~ **已落地（2026-12-03，第一处真落价）**：分组详情页填「充 ¥__ 得 __ 额度」→ 存 `provider.billingUnitCny`（PATCH 白名单 + `buildState` 投影都已加）→ 同步时写进每行 `offer.billingUnitCny` → `offerCost` 折算成本与排序时生效。没填的分组走 `inferBillingUnit` 自动推断只用于体检提示（`inferred` 不写库），两者都拿不到的标 `unit-unverified`。**没填 unit 的站与改动前逐字节等价**，这条改了是「填了才变」的开关式改动。验收：`.test/check-price-unit.mjs` 18 项（含「0/负数/NaN/垃圾都当没填」）。
3. **接管排序**：比价页改用 `rankModels`，`unit-unverified` 的站显示但排在有证据的后面（R7）。
4. **接管落价**：`applySitePricing` 的 ratio 分支改成读 `ratioIn/ratioOut`，`peakBasis` 只认声明（R3）。

---

## 6 还没解的问题

- **unit 的粒度与漂移**：`billingUnitCny` 是「站点级」还是「分组级」？codexpert 这种一站两组、组间倍率差 2 倍的，必须分组级。当前实现按「一次 `normalizePage` = 一个分组」处理，落库时要带 `groupId`。另外它会漂移：充值送 20% 时 unit 实际 ×0.83，促销结束后回弹——所以存的值要带 `at` 时间戳，别当成常量。
- **缓存价缺失时的缺省**：现在退回输入价（不打折），偏保守。inai 的 `cacheWrite` 等于输入价、`cacheRead` 是 1/50，说明「写=原价、读=1/50」是常见结构，可以当先验，但别当事实。
- **`official-gap` 的阈值**：1.1 倍算不算「对不上」？现在 `|ln| > 0.1`（约 ±10%）就提示，可能偏吵，看一周再调。
- **时段窗跨零点 / 站点时区**：当前只处理固定 UTC+8 的两段峰时（沿用 `core/peak.js`）。海外站的「工作日 09:00」是当地时区，`billingUnitCny` 之外还得有 `siteTimezone`。
