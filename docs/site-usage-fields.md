# 站点账单接口 `GET /api/v1/usage` 单条明细的字段清单（实测）

来源：用仓库自己的解密路径（`ensureAdminToken` + `fetchUsagePage`）对 rapid 成功拉取一页，
取单条记录列出**全部字段名**（值已脱敏/截断）。日期样本 2026-12-06，响应外层是
`{ code, message, data: { items: [...] } }`（注意 items 在 `data` 里，不在顶层）。

## 结论：站点**确实**提供首字与耗时

| 字段 | 含义 | 实测值 |
|---|---|---|
| `first_token_ms` | 首字延迟（毫秒） | 3717 |
| `duration_ms` | 整次请求耗时（毫秒） | 10446 |
| `stream` / `request_type` | 是否流式（`true` / `stream`） | true / stream |

所以「站点用量页有首字和延迟」是真的；我们之前 `aggregateLedgerItems` 只取 tokens/成本/倍率，
这两个字段被整条丢掉。现已补上：`avgFirstTokenMs` / `avgDurationMs` / `timingSamples`（均值，
没有就是 null，绝不拿网关探测值冒充）。

## 全部字段（51 个）

```
account_id                  number   346842
actual_cost                 number   0.10734312      ← 实扣（= total_cost × rate_multiplier）
api_key                     object   {…}              ← api_key_id 28105 / 明文不取
api_key_id                  number   28225
billing_mode                string   token
billing_type                number   0
cache_creation_12h_tokens   number   0
cache_creation_1h_tokens    number   0
cache_creation_30m_tokens   number   0
cache_creation_5m_tokens    number   0
cache_creation_cost         number   0
cache_creation_tokens       number   0
cache_read_cost             number   0.1314304
cache_read_tokens           number   328576
cache_ttl_overridden        boolean  false
created_at                  string   2026-12-…（32 字符）
duration_ms                 number   10446            ← 总耗时
first_token_ms              number   3717             ← 首字延迟
group                       object   {…}
group_id                    number   164
id                          number   14751961
image_count                 number   0
image_input_cost            number   0
image_input_size            null
image_input_tokens          number   0
image_output_cost           number   0
image_output_size           null
image_output_tokens         number   0
image_size                  null
image_size_breakdown        null
image_size_source           null
inbound_endpoint            string   /v1/chat/completions
input_cost                  number   0.0002835
input_tokens                number   189
ip_address                  string   175.19.60.233
long_context_billing_applied boolean false
media_type                  null
model                       string   deepseek…
native_compaction_v2        boolean  false
openai_ws_mode              boolean  false
output_cost                 number   0.002465
output_tokens               number   425
rate_multiplier             number   0.8
request_id                  string   client:2…（43 字符）
request_type                string   stream
stream                      boolean  true
subscription_id             null
total_cost                  number   0.1341789        ← 折前
user                        object   {…}
user_agent                  string   ai-sdk/o…（76 字符）
user_id                     number   1935
```

## 我们取 / 我们丢

- **取（落库）**：model、group_id、input_tokens、output_tokens、cache_read_tokens、
  cache_creation_tokens、input_cost、output_cost、cache_read_cost、cache_creation_cost、
  total_cost、actual_cost、rate_multiplier、created_at、billing_mode/billing_type、
  image_count / image_input_cost / image_output_cost、**first_token_ms / duration_ms（本轮新增）**
- **丢**：`api_key_id`（只用于白名单过滤，不落库）、`request_id`、`inbound_endpoint`、
  `ip_address`、`user_agent`、`user` / `api_key` / `group` 三个嵌套对象、图片尺寸类字段、
  `subscription_id`、`long_context_billing_applied` 等布尔位。

## 与「我们自己测的首字/延迟」的关系

站点账单给的是**它自己记录的单请求耗时**；我们的探针/真实调用样本给的是**从我们这边发出**
的观测值（含网络往返）。两边不是同一口径，界面上必须分开标，不能混成一个数。

## 如何判断这笔消费属于我们（归属口径）

账单明细自带 **`api_key` 嵌套对象**，字段实测（值脱敏）：

```
api_key.id / api_key.name / api_key.key(sk-…67) / api_key.status / api_key.group_id
api_key.quota / quota_used / usage_1d / usage_5h / usage_7d / last_used_at / created_at …
```

**判定方法**：拿 `api_key.key` 的**尾号 4 位**，与我们在 `provider.credentials` 里解密出来的
Key 尾号比对——命中就是「我们的」，标签写成 `我们的:<Key 名>`；不命中写 `外部:<Key 名>`。

**为什么不用 `api_key_id` 与站点令牌列表的 token id 比**：实测两者不是同一套编号
（rapid 账单 `api_key_id=28225`，而 `/tokens` 列表是 25917~26436）。那套跨表口径已废弃，
代码里保留的 `usageKeyIds` 只作兜底缓存，不再作为一级判据。

聚合行上会记 `apiKeyLabel`（单类即该类；混着写「主类 等 N 类」）以及
`ownRequests / externalRequests / unknownRequests`，这样界面能直接说「这一天里有多少是别人的消费」。
