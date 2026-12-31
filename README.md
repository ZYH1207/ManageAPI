<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-lockup-dark.svg">
    <img src="docs/logo-lockup.svg" width="320" alt="ManageAPI：AI 中转站管理与统一 API 网关">
  </picture>
</p>

<p align="center">
  <b>管理并监控你的 AI 中转站：跨站比价、降智检测、统一 API 网关，一个 Key 走全部站点。</b>
</p>

<p align="center">
  本地运行的 AI 中转站管理与监控工具：零依赖、零构建，数据不出本机。
</p>

<p align="center">
  <a href="https://github.com/ZYH1207/ManageAPI/stargazers"><img alt="stars" src="https://img.shields.io/github/stars/ZYH1207/ManageAPI?style=flat-square&logo=github&logoColor=white&color=0f766e"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/releases"><img alt="downloads" src="https://img.shields.io/github/downloads/ZYH1207/ManageAPI/total?style=flat-square&label=downloads&color=0f766e"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/github/license/ZYH1207/ManageAPI?style=flat-square&color=0f766e"></a>
  <a href="https://qm.qq.com/q/C5dCg2ZL4k" title="QQ 群 361801207"><img alt="QQ 群 361801207" src="docs/qq-icon.svg" width="20" height="20"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/blob/main/package.json"><img alt="version" src="https://img.shields.io/github/package-json/v/ZYH1207/ManageAPI?style=flat-square&label=version&color=0f766e"></a>
  <a href="https://nodejs.org/"><img alt="node" src="https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/blob/main/package.json"><img alt="zero dependencies" src="https://img.shields.io/badge/dependencies-0-0f766e?style=flat-square"></a>
</p>

<p align="center">
  <b>简体中文</b> · <a href="README.en.md">English</a>
</p>

<p align="center">
  🌐 官网：<a href="https://mapi.go.altare.global/">mapi.go.altare.global</a>
</p>

<p align="center">
  <a href="#快速开始"><img alt="get started" src="https://img.shields.io/badge/GET_STARTED-0f766e?style=for-the-badge"></a>
  <a href="docs/"><img alt="docs" src="https://img.shields.io/badge/DOCS-115e59?style=for-the-badge&logo=readthedocs&logoColor=white"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/issues"><img alt="issues" src="https://img.shields.io/badge/ISSUES-b42318?style=for-the-badge&logo=github&logoColor=white"></a>
</p>

---

[快速开始](#快速开始) · [界面](#界面) · [核心设计](#核心设计) · [数据与安全](#数据与安全) · [已知限制](#已知限制) · [开发](#开发)

## 它解决什么

同时买几个中转站的人都会撞上这三件事：

1. **算不清哪家划算。** 标价有 `$2.5/M`、有「0.4 倍」、有按千 token、有按次，不统一口径就没法比。
2. **不知道有没有降智。** 站还活着，但悄悄换成便宜模型，或压低 `max_tokens` 只吐一半；探活查不出来。
3. **切换很烦。** 每个客户端一份 base_url + Key，哪家便宜就挨个改。

对应三个能力：**比价**、**探针**、**网关**。

## 快速开始

需要 **Node.js ≥ 20**，没有依赖，不用 `npm install`。

```bash
git clone https://github.com/ZYH1207/ManageAPI.git
cd ManageAPI
node daemon/index.js
```

打开 <http://127.0.0.1:4319/>。首次启动会在 `~/.manage-api/` 生成数据目录和加密密钥。

```bash
node daemon/index.js --port 5000   # 指定端口（被占用会自动往后找）
node daemon/index.js --open        # 启动后自动开浏览器
```

**Windows 桌面版（可选）**

不想开终端的话，去 [Releases](https://github.com/ZYH1207/ManageAPI/releases) 下载 `ManageAPI_<版本>_x64-setup.exe`。装好后从开始菜单打开面板，关窗收进托盘，网关继续在后台服务。桌面版与源码版共用同一份 `~/.manage-api` 数据，卸载不会删除数据；首版升级方式为手动下载新安装包。

**五步上手**

1. **站点**页添加中转站（地址以 `/v1` 结尾），粘贴 Key
2. 点 **一键同步**：拉模型、读余额、识别分组
3. 分组没认出来，就在卡片上的**分组倍率**面板点 **重新读取**，选实际买的档位
4. 缺官方价的模型去 **基准价**页补上，或载入内置参考价
5. 去 **探针**页跑一次检测，让程序知道哪些站可信

之后就交给网关自动选站；也可以在 **智能决策**页手动调序。

## 界面

AI 中转站管理面板：左侧九页，每页一件事。深色模式、中英双语（跟随浏览器语言，偏好存 `localStorage`），顶栏「文档」打开内置说明。

| 页面 | 用途 |
|---|---|
| **概览** | 一句话结论、关键指标、余额趋势、站点榜 |
| **站点** | 余额曲线、倍率变动、上游公告；站点与 Key 管理 |
| **免费** | 免费模型与平台积分，独立成页、不参与付费比价 |
| **比价** | 同一模型跨站对比，行内改价 |
| **智能决策** | 路由候选排序，可手动调整 |
| **探针** | 指纹 / 截断 / 计费 / 缓存四项检测 |
| **网关** | 一个入口接管全部流量，含决策日志 |
| **用量** | 按天 / Key / 模型 / 站点统计 token |
| **基准价** | 倍率换算的参照表 |

![ManageAPI 概览页：AI 中转站余额与用量监控](docs/screenshot-overview.png)
![ManageAPI 站点页：中转站余额、分组与 Key 管理](docs/screenshot-providers.png)
![ManageAPI 比价页：跨站模型价格对比](docs/screenshot-pricing.png)
![ManageAPI 智能决策页：候选排序、质量与有效成本](docs/screenshot-decision.png)

## 核心设计

### 1. 跨站比价：所有价格换到同一把尺子

```
折算价（元/Mtok） = 标价 × 分组倍率 × 成本口径 ÷ 汇率
```

三个容易混的东西：

- **两个币种**：钱包币种（余额/账单）和标价币种（价目表数字）不是一回事。「美元标价、人民币扣费」很常见，不分开就会把 7 倍差价当成真实价差。
- **成本口径**：一个标价数字实际扣多少钱。1 元当 $1 用就是 ×1，按 7.2 折算就是 ×7.2。实测优先，其次手填；没测没填按 ×1 算，并在界面标「未实测」。
- **倍率是算出来的**：实际单价 ÷ 同档基准价。「分组」就是你买的那一档套餐，价格能差好几倍；站点自述的倍率只做对照，差 20% 以上标「自述与实付不符」。

硬规矩：峰谷只认站点声明；`per 1K` 和按次计费不跟按 token 混排；算出来明显不可能的行直接禁排——宁可不排，也不给假便宜占榜首。完整规则见 [`docs/price-normalization-spec.md`](docs/price-normalization-spec.md)。

### 2. 降智检测：查出「还能用，但不是原来那个模型」

每个模型发 3~5 个流式请求，各对一种偷工方式：

| 偷工 | 怎么查 | 判定 |
|---|---|---|
| **掉包** | 要求精确输出 `{"fp":"7Q2K","calc":391}` | JSON 是否精确匹配 |
| **砍额度** | 要求数到 120，同时请求 `max_tokens: 1500` | 最高数字 < 120，或 `finish_reason=length` 却 token 数远低 |
| **虚报** | 对比 `usage.prompt_tokens` 与提示词实际规模 | 超过预期 3 倍即标记 |
| **缓存** | 连发两次相同长前缀 | 只看第二次的 `cached_tokens`，不参与排序 |

两个维度分开算，不揉成一个加权和：

```
可用率 = (探针成功 + 真实流量成功) / (成功 + 真正的故障)
完整性 = 指纹通过率 × 0.5 + 未截断率 × 0.3 + 计费正常率 × 0.2
探测质量 = 可用率 × 完整性
```

失败先归因：5xx / 超时 / 连不上算故障；余额不足、限流、模型不在分组只算冷却。任一维度低于 0.8 标记不可用、默认兜底。评分默认 6 小时过期——过期数据比没有数据更危险。页面上有「放行可疑供给」开关，打开后可疑供给按有效成本正常竞争。

![探针页](docs/screenshot-probes.png)

### 3. 统一网关：一个 Key 走全部站点

```
有效成本 = 期望价格 ÷ 质量
质量 = 探测质量 × 快慢
```

直观含义是「为一份可信输出实际付了多少钱」。质量掉一半，成本就翻倍；便宜 10% 但降智 30% 的站压不住。快慢也折进质量，按短 / 中 / 长三档对话长度同档比较，不拿小请求给大请求定价。

选站顺序：排除不可信 / 过期 → 按有效成本升序 → 第一个失败就在响应给客户端**之前**换下一个。流式的关键边界是：必须读到第一个 chunk 并确认不是错误，才提交响应头。

![网关页](docs/screenshot-gateway.png)

客户端这样填：

| 客户端方言 | Base URL | 鉴权 |
|---|---|---|
| OpenAI 兼容 | `http://127.0.0.1:4319/v1` | `Authorization: Bearer sk-mapi-...` |
| OpenAI Responses（Codex） | `http://127.0.0.1:4319/v1` | `Authorization: Bearer sk-mapi-...` |
| Anthropic Messages | `http://127.0.0.1:4319` | `x-api-key: sk-mapi-...` |
| Gemini | `http://127.0.0.1:4319` | `x-goog-api-key: sk-mapi-...`，也认 `?key=` |

四种方言共用一套 Key、选站、记账和月度限额；上游只要 OpenAI 兼容中转站。完整映射见 [`docs/protocols-responses.md`](docs/protocols-responses.md)。

### 免费额度、用量与监控

- **免费池独立**：免费模型和平台积分不参与付费比价，也不参与自动选站。用 `http://127.0.0.1:4319/free/v1` 或模型前缀 `free/` 走免费池；用尽返回 `402 free_pool_exhausted`，不会静默回落付费。
- **用量只算经过网关的请求**：按天 × Key × 站点 × 模型聚合，存 `usage.json`。每个客户端建议单独建 Key，可设月度 token 上限。
- **监控**：每 30 分钟读一次站点接口（不花 token），看余额、真实账单、倍率变动和公告。账单直接读站点自己的 `/api/v1/usage`，不用网关估算——约 26% 的 token 不会带 `usage` 回来，估算能差 7~10 倍。

## 数据与安全

所有数据在 `~/.manage-api/`：

| 文件 | 内容 |
|---|---|
| `db.json` | 站点、凭据（密文）、供给、价格、探针、监控历史 |
| `master.key` | AES-256-GCM 密钥，首次启动生成，权限 0600 |
| `benchmark.json` / `free.json` | 基准价表 / 免费池账号与积分 |
| `usage.json` / `responses.json` | 用量聚合 / Responses 会话状态 |

- **备份**：启动时和每 24 小时复制到 `manage-api-backups/`，默认留 30 份。恢复时 `db.json` 和 `master.key` 必须配对，否则所有 Key 都解不开；备份里有密钥，别提交、别放公共网盘。
- `MANAGE_API_HOME=/path/to/data node daemon/index.js` 可换数据目录；备份保留份数用 `MANAGE_API_BACKUP_KEEP` 调整。
- **只监听 `127.0.0.1`**，并校验 `Host` 头只接受本机名，防 DNS rebinding；写接口要求 `Content-Type: application/json`。不要用反向代理暴露到公网。
- **威胁模型**：Key 加密防的是备份泄露、误传文件、误提交仓库，不防本机已被攻破。

## 进阶

同一个 daemon 可以被多个前端共用。`settings.ignoredModels` 是路由级忽略（网页版「忽略模型」写这份），`settings.panelIgnoredModels` 只影响某个面板自己的显示；`GET /api/state?panel=1` 返回面板视图，写回用 `PATCH /api/settings`。

## 已知限制

- **余额和账单都要站点登录态**；导入型会话受站点登录寿命限制，到期要重新导入，站点开了人机验证时自动登录过不去。
- **成本口径不测就按 ×1 算**；美元标价、人民币扣费的站会显得便宜约 7 倍，界面上会标「未实测」。粒度目前到站点/分组，同一站不同分组要手填覆盖。
- **只代理对话类接口**：OpenAI chat/models、Responses、Anthropic messages/count_tokens、Gemini generateContent；embeddings / images 没做。
- **Responses 方言只保证共同子集无损**；`custom` 工具会近似成 function，服务端托管工具和加密推理会降级并留日志。
- **用量依赖上游返回 `usage`**；不返回的请求记 0 token，但请求数仍计入。
- **探针只能证明「不慢」，证明不了「快」**；快慢评分优先用真实流量，按 prompt 大小分档。
- **一次「探测全部」最多 20 个**；按最久没探过的轮转，冷却中的站跳过。
- **按次计费的供给不参与「最便宜」比价**（量纲不同）。
- **同一时间只能跑一个实例。**

## 开发

没有构建步骤：改前端刷新浏览器即可，改后端重启进程。

```bash
npm test                     # 离线测试，自起假上游，跑完退出
node daemon/index.js --open  # 本地开发
```

`core/` 不依赖任何宿主，可以单独复用；设计文档、协议映射和完整测试清单见 [`docs/`](docs/)。

## 致谢

- [bejix/upstream-ops](https://github.com/bejix/upstream-ops) —— 站点页的卡片式布局、分组/倍率配色参考了它的设计；数据与交互都是本项目自己实现的。

## 反馈

- Issue：<https://github.com/ZYH1207/ManageAPI/issues>
- 想一起做？见 [RECRUITING.md](RECRUITING.md)
- QQ 群：[361801207](https://qm.qq.com/q/C5dCg2ZL4k)
- 邮箱：<2385377554@qq.com>
- 博客：<https://zyh1207.github.io/>

## License

[MIT](LICENSE)
