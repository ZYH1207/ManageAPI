<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-lockup-dark.svg">
    <img src="docs/logo-lockup.svg" width="320" alt="ManageAPI — AI relay manager and unified API gateway">
  </picture>
</p>

<p align="center">
  <b>Manage and monitor your AI relays: cross-site price comparison, degradation detection, and one OpenAI-compatible gateway for every site.</b>
</p>

<p align="center">
  A local-first AI relay manager and monitor: zero dependencies, no build step, your data never leaves the machine.
</p>

<p align="center">
  <a href="https://github.com/ZYH1207/ManageAPI/stargazers"><img alt="stars" src="https://img.shields.io/github/stars/ZYH1207/ManageAPI?style=flat-square&logo=github&logoColor=white&color=0f766e"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/releases"><img alt="downloads" src="https://img.shields.io/github/downloads/ZYH1207/ManageAPI/total?style=flat-square&label=downloads&color=0f766e"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/github/license/ZYH1207/ManageAPI?style=flat-square&color=0f766e"></a>
  <a href="https://qm.qq.com/q/C5dCg2ZL4k" title="QQ group 361801207"><img alt="QQ group 361801207" src="docs/qq-icon.svg" width="20" height="20"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/blob/main/package.json"><img alt="version" src="https://img.shields.io/github/package-json/v/ZYH1207/ManageAPI?style=flat-square&label=version&color=0f766e"></a>
  <a href="https://nodejs.org/"><img alt="node" src="https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/blob/main/package.json"><img alt="zero dependencies" src="https://img.shields.io/badge/dependencies-0-0f766e?style=flat-square"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <b>English</b>
</p>

<p align="center">
  <a href="#quick-start"><img alt="get started" src="https://img.shields.io/badge/GET_STARTED-0f766e?style=for-the-badge"></a>
  <a href="docs/"><img alt="docs" src="https://img.shields.io/badge/DOCS-115e59?style=for-the-badge&logo=readthedocs&logoColor=white"></a>
  <a href="https://github.com/ZYH1207/ManageAPI/issues"><img alt="issues" src="https://img.shields.io/badge/ISSUES-b42318?style=for-the-badge&logo=github&logoColor=white"></a>
</p>

---

[Quick start](#quick-start) · [Screens](#screens) · [Core design](#core-design) · [Data and security](#data-and-security) · [Known limitations](#known-limitations) · [Development](#development)

## What it solves

If you buy from several AI relays, three things get in the way:

1. **You cannot tell which is cheaper.** Some quote `$2.5/M`, some quote "0.4×", some bill per 1K tokens, others per request — without normalising units there is no comparison.
2. **You cannot tell whether quality dropped.** The relay is alive, but it quietly forwards to a cheaper model or lowers `max_tokens` so answers get cut short. Health checks never catch this.
3. **Switching is tedious.** Every client needs its own base URL and key, and you edit each one whenever a site gets cheaper.

ManageAPI addresses these with **price comparison**, **probing**, and a **gateway**.

## Quick start

Requires **Node.js ≥ 20**. No dependencies, no `npm install`.

```bash
git clone https://github.com/ZYH1207/ManageAPI.git
cd ManageAPI
node daemon/index.js
```

Open <http://127.0.0.1:4319/>. The first run creates `~/.manage-api/` with the data directory and an encryption key.

```bash
node daemon/index.js --port 5000   # custom port (walks forward if taken)
node daemon/index.js --open        # open the browser on start
```

**Windows desktop app (optional)**

If you'd rather not use a terminal, download `ManageAPI_<version>_x64-setup.exe` from [Releases](https://github.com/ZYH1207/ManageAPI/releases). Launch the panel from the Start menu; closing the window hides it to the tray and the gateway keeps running. The desktop app shares the same `~/.manage-api` data with the CLI, and uninstalling does not delete your data. Upgrades are manual (download and run the new installer).

**Five steps**

1. Add a relay on **Sites** (the URL must end with `/v1`), paste its key
2. Hit **Sync all**: fetch models, read balance, detect groups in one pass
3. If the group wasn't detected, open the **Group ratios** panel, click **Reload** and pick the tier you actually bought
4. Fill in missing official prices on **Benchmarks**, or load the built-in reference
5. Run one **Probes** pass so the app knows which sites are trustworthy

From then on the gateway picks sites automatically; you can also reorder candidates by hand on **Routing**.

## Screens

The AI relay management panel: nine pages on the left, one job each. Dark mode, bilingual UI (follows the browser language, preference stored in `localStorage`), and a built-in manual behind **Docs**.

| Page | Purpose |
|---|---|
| **Overview** | Headline conclusion, key stats, balance trend, site ranking |
| **Sites** | Balance trend, ratio changes, upstream notices; relay and key management |
| **Free** | Free models and platform credits, kept out of paid comparison |
| **Pricing** | The same model compared across sites, prices editable inline |
| **Routing** | Candidate order, with manual overrides |
| **Probes** | Fingerprint / truncation / billing / cache checks |
| **Gateway** | One endpoint for all traffic, with a routing log |
| **Usage** | Tokens by day / key / model / site |
| **Benchmarks** | The baseline that ratios convert against |

![ManageAPI overview: AI relay balances and usage](docs/screenshot-overview-en.png)
![ManageAPI sites: relay balances, groups and key management](docs/screenshot-providers-en.png)
![ManageAPI pricing: cross-site model price comparison](docs/screenshot-pricing-en.png)
![ManageAPI routing: candidate ranking, quality and effective cost](docs/screenshot-decision-en.png)

## Core design

### 1. Cross-site pricing: one ruler for everything

```
converted price (CNY/Mtok) = quoted price × group ratio × cost basis ÷ FX rate
```

Three things sites rarely put on the same page:

- **Two currencies, not one.** The wallet currency (balances/bills) and the price-list currency (those digits) are different. "Quoted in USD, charged in CNY" is common; conflating them turns a 7× difference into a fake price gap.
- **Cost basis.** How much one quoted digit actually costs: ¥1 treated as $1 is ×1, a 7.2 conversion is ×7.2. Measure first, type it in second; if neither, it is treated as ×1 and the UI labels the row **unmeasured**.
- **Ratios are derived.** Your actual unit price ÷ the same-tier benchmark. A "group" is the tier you bought, and prices can differ by multiples; the site's advertised ratio is only a cross-check — over 20% apart is flagged as "claims and actual don't match".

Hard rules: peak/off-peak comes only from site declarations; per-1K and per-request supplies never mix with per-token; impossible rows are excluded from ranking — better no ranking than a fake cheapest on top. Full rules in [`docs/price-normalization-spec.md`](docs/price-normalization-spec.md) (Chinese).

### 2. Degradation detection: still works, but no longer the same model

Each model gets 3–5 streamed requests, one per trick:

| Trick | How it is caught | Verdict |
|---|---|---|
| **Swap** | Demand exact output `{"fp":"7Q2K","calc":391}` | exact JSON match |
| **Truncation** | Ask it to count to 120 while requesting `max_tokens: 1500` | highest number < 120, or `finish_reason=length` with far fewer tokens |
| **Inflation** | Compare `usage.prompt_tokens` with the prompt's actual size | flagged above 3× expected |
| **Cache** | Two identical long prompts | read `cached_tokens` on the second; displayed only, never ranked |

Two dimensions, computed separately:

```
availability = (probe success + real traffic success) / (success + genuine failures)
integrity    = fingerprint pass × 0.5 + no-truncation rate × 0.3 + billing-normal rate × 0.2
probe quality = availability × integrity
```

Failures are attributed first: 5xx / timeout / connection errors count as outages; insufficient balance, rate limiting and "model not in this group" only become cooldowns. Either dimension below 0.8 marks the supply unusable and pushes it to the fallback. Scores expire after 6 hours by default — stale data is more dangerous than no data. The Probes page has an **Allow suspicious supplies** switch if you want them to compete anyway.

![Probes](docs/screenshot-probes.png)

### 3. Unified gateway: one key for every site

```
effective cost = expected price ÷ quality
quality        = probe quality × speed
```

It reads as "what you actually pay for one trustworthy answer". Halve the quality and the cost doubles, so "10% cheaper but 30% dumber" cannot win. Speed folds into quality and is compared **within the same chat-length tier** (short / medium / long) — small requests never price large ones.

Selection order: drop untrusted / expired → sort by effective cost → if the first fails, switch to the next **before** answering the client. The streaming boundary that matters: **the first chunk must be read and confirmed not to be an error before committing response headers**.

![Gateway](docs/screenshot-gateway.png)

In your client:

| Client dialect | Base URL | Auth |
|---|---|---|
| OpenAI-compatible | `http://127.0.0.1:4319/v1` | `Authorization: Bearer sk-mapi-...` |
| OpenAI Responses (Codex) | `http://127.0.0.1:4319/v1` | `Authorization: Bearer sk-mapi-...` |
| Anthropic Messages | `http://127.0.0.1:4319` | `x-api-key: sk-mapi-...` |
| Gemini | `http://127.0.0.1:4319` | `x-goog-api-key: sk-mapi-...`, `?key=` also accepted |

All four share one set of keys, routing, accounting and monthly caps; upstream only needs to be an OpenAI-compatible relay. Full mapping in [`docs/protocols-responses.md`](docs/protocols-responses.md).

### Free pool, usage, monitoring

- **Free pool is separate**: free models and platform credits stay out of paid comparison and automatic routing. Use `http://127.0.0.1:4319/free/v1` or the `free/` model prefix; when it runs dry the gateway returns `402 free_pool_exhausted` and never silently falls back to paid.
- **Usage counts gateway traffic only**: aggregated by day × key × site × model into `usage.json`. Give each client its own key and set a monthly token cap per key.
- **Monitoring** reads site APIs every 30 minutes (no tokens): balances, real bills, ratio changes and notices. Bills come straight from the site's `/api/v1/usage` — about 26% of tokens never arrive with `usage`, so estimates can be 7–10× off.

## Data and security

Everything lives in `~/.manage-api/`:

| File | Contents |
|---|---|
| `db.json` | Sites, credentials (encrypted), supplies, prices, probes, monitoring history |
| `master.key` | AES-256-GCM key, generated on first run, mode 0600 |
| `benchmark.json` / `free.json` | Baseline prices / free-pool accounts and credits |
| `usage.json` / `responses.json` | Usage aggregates / Responses session state |

- **Backups**: copied on start and every 24 hours to `manage-api-backups/`, keeping 30 by default. Restore `db.json` and `master.key` as a pair — restoring only the db leaves every key undecryptable. Backups contain the key: never commit them, never put them on public storage.
- `MANAGE_API_HOME=/path/to/data node daemon/index.js` relocates the data; `MANAGE_API_BACKUP_KEEP` changes retention.
- **Binds to `127.0.0.1` only** and validates the `Host` header against local names — that guards against DNS rebinding. Write endpoints also require `Content-Type: application/json`. Do not expose it through a reverse proxy.
- **Threat model**: key encryption protects against leaked backups, files sent to the wrong place, and accidental commits; it does not protect against a compromised machine.

## Advanced

One daemon can serve several front ends. `settings.ignoredModels` is the routing-level ignore list (written by the web UI), while `settings.panelIgnoredModels` only affects what one panel displays. `GET /api/state?panel=1` returns the panel view; write back with `PATCH /api/settings`.

## Known limitations

- **Balance and billing need a site login session.** Imported sessions are bounded by the site's own login lifetime; CAPTCHA-protected sites cannot be logged in automatically.
- **Cost basis defaults to ×1 without measuring.** A USD-quoted / CNY-charged site looks about 7× cheaper than it is; the row is labelled **unmeasured**. Granularity is per site/group, so groups that differ need a manual override.
- **Conversational endpoints only**: OpenAI chat/models, Responses, Anthropic messages/`count_tokens`, Gemini `generateContent`; embeddings and images are not implemented.
- **Responses guarantees a lossless common subset only**: `custom` tools map approximately to functions; hosted tools and encrypted reasoning degrade with a log.
- **Usage depends on upstream returning `usage`.** Requests without it record 0 tokens but still count as requests.
- **A probe proves "not slow", never "fast".** Speed scoring prefers real traffic and compares within prompt-size buckets.
- **One "Probe all" click covers at most 20 supplies**: longest-unprobed first, cooldowns skipped.
- **Per-request supplies don't compete for "cheapest"** (different unit).
- **Only one instance at a time.**

## Development

No build step: edit the front end and refresh; restart the process for back-end changes.

```bash
npm test                     # offline suite, spins up a fake upstream, exits
node daemon/index.js --open  # local development
```

`core/` has no host dependencies and can be reused on its own. Design documents, protocol mappings and the full test list live in [`docs/`](docs/).

## Credits

- [bejix/upstream-ops](https://github.com/bejix/upstream-ops) — the site-card layout and low-saturation group/ratio colouring are inspired by this project. Data and interactions are implemented here.

## Feedback

- Issues: <https://github.com/ZYH1207/ManageAPI/issues>
- Want to help? See [RECRUITING.md](RECRUITING.md)
- QQ group: [361801207](https://qm.qq.com/q/C5dCg2ZL4k)
- Email: <2385377554@qq.com>
- Blog: <https://zyh1207.github.io/>

## License

[MIT](LICENSE)
