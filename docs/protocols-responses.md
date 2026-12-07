# OpenAI Responses 入站方言

Codex 等客户端说 `POST /v1/responses`；网关把它翻译成 OpenAI `chat/completions`
发给上游，再把结果翻回 Responses 形状。这样上游只需要是 OpenAI 兼容站点，
模型本身不需要支持 Responses。

## 配置 Codex

```toml
model = "deepseek-v4.1-flash"
model_provider = "manage-api"

[model_providers.manage-api]
name = "ManageAPI"
base_url = "http://127.0.0.1:4319/v1"
env_key = "MANAGE_API_KEY"
wire_api = "responses"
```

`base_url` 到 `/v1` 为止，Codex 自己拼 `/responses`。

## 请求映射（Responses → chat/completions）

| Responses | chat/completions | 说明 |
|---|---|---|
| `instructions` | 前置 `system` 消息 | 本次传了就替换上一轮的 |
| `input` 字符串 | `user` 消息 | |
| `input[].type = "message"` | `messages[]` | `developer` → `system` |
| `input[].type = "function_call"` | assistant `tool_calls` | 用 `call_id` 对齐 |
| `input[].type = "function_call_output"` | `role:"tool"` + `tool_call_id` | |
| `input[].type = "custom_tool_call"` | assistant `tool_calls`，参数包成 `{"input":"..."}` | |
| `input[].type = "custom_tool_call_output"` | `role:"tool"` | |
| `input[].type = "reasoning"` / `item_reference` | 忽略 | 上游没有对应条目 |
| `input[].content[].input_text` / `output_text` | text part | |
| `input[].content[].input_image` | `image_url` | 只有 `file_id` 时降级为文本占位 |
| `input[].content[].input_file` | 文件名文本占位 | chat 没有通用文件输入 |
| `tools[].type = "function"` | `{type:"function", function:{...}}` | 扁平 → 嵌套 |
| `tools[].type = "custom"` | function + 单个 `input` 字符串参数 | 近似映射，见下 |
| `tools[].type = "web_search"` 等 | 忽略并打日志 | 服务端托管工具 |
| `tool_choice` | `auto` / `none` / `required` / `{type:"function",...}` | |
| `max_output_tokens` | `max_tokens` | |
| `text.format` | `response_format` | `json_schema` / `json_object` |
| `temperature` / `top_p` / `parallel_tool_calls` | 原样透传 | |
| `user` / `metadata.user_id` | `user` | |
| `store` | 不发给上游，只决定网关是否保存 | 默认 true |
| `previous_response_id` | 展开成历史 messages | 见下 |
| `reasoning` / `include` / `truncation` / `background` / `prompt_cache_key` / `max_tool_calls` | 忽略并打日志 | 上游没有对应能力 |

## 响应映射（chat/completions → Responses）

非流式返回一个 `response` 对象：

```json
{
  "id": "resp_...",
  "object": "response",
  "status": "completed",
  "model": "deepseek-v4.1-flash",
  "output": [
    { "type": "message", "role": "assistant",
      "content": [{ "type": "output_text", "text": "...", "annotations": [] }] },
    { "type": "function_call", "call_id": "...", "name": "...", "arguments": "..." }
  ],
  "usage": {
    "input_tokens": 10,
    "input_tokens_details": { "cached_tokens": 0 },
    "output_tokens": 2,
    "output_tokens_details": { "reasoning_tokens": 0 },
    "total_tokens": 12
  }
}
```

流式事件顺序（每帧带 `event:` 名和递增的 `sequence_number`）：

```
response.created
response.in_progress
response.output_item.added          (message / reasoning / function_call / custom_tool_call)
response.content_part.added
response.output_text.delta × N
response.output_text.done
response.content_part.done
response.output_item.done
response.completed                  (带完整 output 与 usage)
```

上游因 `max_output_tokens` 截断（`finish_reason: "length"`）或内容过滤
（`finish_reason: "content_filter"`）时，收尾事件是 `response.incomplete`，
`status` 为 `incomplete`，`incomplete_details.reason` 分别是
`max_output_tokens` / `content_filter`；上游在流中途报错时是 `response.failed`。

工具调用用 `response.function_call_arguments.delta/done`；custom 工具用
`response.custom_tool_call_input.delta/done`。reasoning 正文用
`response.reasoning_summary_text.delta/done` 输出，但**没有签名**。

## custom 工具

Responses 的 `custom` 工具是自由格式输入（典型是 Codex 的 `apply_patch`）。
chat 只有 function（JSON 参数），所以网关把它映射成：

```json
{
  "type": "function",
  "function": {
    "name": "apply_patch",
    "parameters": {
      "type": "object",
      "properties": { "input": { "type": "string" } },
      "required": ["input"]
    }
  }
}
```

模型返回后，网关把 `{"input":"..."}` 解包，再以 `custom_tool_call` 条目交回客户端。
这是**近似**映射：如果客户端严格依赖 custom 工具的原始事件形状，需要实测校准。

## previous_response_id

上游是无状态的，所以网关自己保存每一轮的 `messages` 和 assistant 输出：

- 默认保存（`store !== false`），最多 200 轮、总计 64MB、24 小时过期；
- 下一轮带 `previous_response_id` 时，把保存的 messages 拼到新 input 前面；
- 本次传了 `instructions` 就替换，没传就沿用保存的那份；
- 找不到或已过期时返回 400，并说明原因；
- 保存的记录带创建它的网关 Key，`GET/DELETE /v1/responses/:id` 和
  `previous_response_id` 续接都只允许同一个 Key 使用；
- `MANAGE_API_RESPONSE_STORE=0` 完全关闭，`store:false` 单轮关闭。

数据落在 `~/.manage-api/responses.json`，是**明文对话内容**，和 `db.json` 一样
属于本机数据，不要提交仓库或放公共网盘。

## 降级清单

| 能力 | 处理 |
|---|---|
| 文本 / 流式 / 函数调用 / usage / 错误 | 无损 |
| reasoning 正文 | 映射成 reasoning 条目，签名丢失 |
| `custom` 工具 | 近似映射成 function |
| `input_file` | 文件名文本占位 |
| `previous_response_id` | 网关自建存储模拟，语义与 OpenAI 不同 |
| 服务端托管工具 | 忽略并打日志 |
| 加密推理 / `include` | 忽略并打日志 |
| `background` / `truncation` / `prompt_cache_key` | 忽略并打日志 |

## 测试

```bash
node .test/check-responses.mjs
```

覆盖：字符串/多模态 input、function_call 多轮闭环、工具与 custom 工具、
非流式与流式映射、`previous_response_id` 续接、错误形状。
