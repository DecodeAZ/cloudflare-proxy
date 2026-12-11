# AGENTS.md

## Project overview

Cloudflare Workers project (static assets + `_worker.js` proxy) for a GitHub/Docker acceleration proxy. Zero build step, zero dependencies — HTML + Tailwind CDN + vanilla JS.

## File structure

```
_worker.js          Cloudflare Workers script (proxy routing + static asset serving)
index.html          Landing page (hero, features, tabs, FAQ, CTA)
gh.html             GitHub acceleration page (URL generator, usage examples)
docker.html         Docker acceleration page (OS-specific config tabs)
docs.html           Deployment guide (Workers setup steps + FAQ)
stats.html          Private request-stats admin page (quota bar + per-day IP table; not in nav)
wrangler.jsonc      Workers config: assets binding + PROXY_STATS DO (SQLite migration)
assets/css/style.css  Shared styles (animations, keyframes, reduced-motion)
assets/js/layout.js   Shared layout (tailwind.config, navbar, footer — injected on DOM ready)
assets/js/main.js     Shared JS (tabs, copy buttons, auto-init on DOMContentLoaded)
assets/js/gh.js       GitHub page URL generator logic
assets/js/docker.js   Docker page OS tab switcher
assets/js/config.js   Local-preview domain config (served dynamically by the Worker from env.DOMAIN when deployed)
assets/icons/         favicon.svg (referenced by all public pages + /stats)
```

## Architecture notes

- **No build tooling.** Open any `.html` directly in a browser. No `package.json`, no `npm`.
- **Tailwind via CDN.** Every page loads `https://cdn.tailwindcss.com` followed by `assets/js/layout.js`, which sets the custom `brand` color palette via `tailwind.config`. Do not add Tailwind CLI or PostCSS unless the project switches away from CDN.
- **Fonts from Google Fonts CDN.** IBM Plex Sans (display) + JetBrains Mono (code). Linked via `<link>` in each `<head>`.
- **All icons are inline SVGs** (Lucide-style) — no icon library dependency.
- **Vanilla JS only.** No framework.
- **Shared layout is JS-injected.** `assets/js/layout.js` renders the navbar and footer on DOM ready; nav active state is derived from `location.pathname`. Each page's HTML contains only page-specific content. When adding a page, add its entry to `NAV_LINKS` in `layout.js` (nav/footer/styling then update everywhere automatically).
- **No SEO/crawler footprint.** robots.txt disallows all crawlers, every page carries `<meta name="robots" content="noindex, nofollow">`, and there is no sitemap/canonical/OG/JSON-LD markup. Do not re-add search-engine metadata.

### _worker.js routing

`_worker.js` is the Worker main script (configured by `wrangler.jsonc`): the Worker handles proxy routes, everything else falls through to the `ASSETS` static binding. Routing logic:

| Request path | Behavior |
|---|---|
| `OPTIONS *` | Return 204 CORS preflight |
| `/v2/*`、`/<registry>/*`（Docker 形态） | 区域限制：仅中国大陆 IP（`request.cf` 国家码、`CF-IPCountry` 兜底），否则 429 `REGION_RESTRICTED`；不可识别 fail-closed |
| `/v2/auth` | 统一 token 端点：按 `realm` 参数分发到对应 registry 的 token 端点（无参数默认 Hub；SSRF 白名单校验），`service`/`scope` 原样透传 |
| `/v2/` (ping, no credentials) | 401 challenge with realm rewritten to `/v2/auth` — the daemon only learns the auth method from the ping response |
| `/v2/<registry>/...` | daemon-style third-party registry pull (`docker pull domain/ghcr.io/owner/img` sends `/v2/ghcr.io/owner/img/...`); first name segment matched against `DOCKER_REGISTRIES` |
| `/v2/...` | Proxy to Docker Hub Registry API (`registry-1.docker.io`) |
| `/<registry>/<path>` | If first segment is known registry (ghcr.io, quay.io, etc), proxy (manual/curl form, no `/v2/` prefix) |
| `/https://...` or `/http://...` | Strip leading `/`, proxy to target URL；raw 上游 5xx/429 时 fallback 到 jsDelivr gh CDN（内部 trusted 源） |
| `/stats` | Private stats page `stats.html` (via the extensionless `.html` fallback; not linked in nav) |
| `/assets/js/config.js` | Generated at runtime from `env.DOMAIN` (default `example.com`) — overrides the repo's static copy（需在 `wrangler.jsonc` assets 里声明 `run_worker_first` 才会执行，见下） |
| Everything else | `env.ASSETS.fetch(request)` — serve static file |

**Assets-first routing pitfall**: Cloudflare 的静态资产层默认在 Worker 脚本之前命中匹配路径——`/assets/js/config.js` 这类需要运行时动态生成的拦截点，必须在 `wrangler.jsonc` 的 `assets` 里声明 `"run_worker_first": ["/assets/js/config.js"]` 才会执行，否则拦截是死代码：GET 返回旧版本资产缓存（`CF-Cache-Status: HIT` + 旧静态文本），POST 被资产层回 405。注意这两个症状都**不能**用来判断 Worker 脚本版本（脚本可能已是新版）；判断脚本是否生效用 `wrangler deployments status`（API 权威）。另外本地 `npx wrangler deploy` 会把磁盘上所有未被 `.assetsignore` 排除的目录一并上传（Git 构建端没有 `.mimosa` 等本地工具目录），新增本地目录后务必同步 `.assetsignore`，否则内部状态文件会被公开托管。

Key features:
- **Docker auth**: 401 → parse WWW-Authenticate → fetch token → retry with Bearer；所有 registry 的 401 挑战 realm 一律改写为本代理 `/v2/auth?realm=<原始 realm>`（daemon 不再直连 auth.docker.io / ghcr.io 等取 token——国内直连常不通），`/v2/auth` 按 realm 参数分发（SSRF 白名单不变）；Docker Hub 凭据只发 Hub token 端点，第三方 registry（ghcr/quay…）一律匿名取 token（daemon 为镜像主机存的 Basic 会被剥除，否则必被第三方拒绝）
- **raw fallback**: `raw.githubusercontent.com` 上游 5xx/429（GET 无 Range）时自动切 `cdn.jsdelivr.net/gh/{owner}/{repo}@{ref}/{path}`；回退仅接受 2xx/3xx（其 404——如 jsDelivr 大小超限——不掩盖主源错误）；回退源经 `trusted` 参数透传跳过面向用户的 `ALLOWED_HOSTS` 门控（固定模板构造、非用户输入），内网/保留地址检查不豁免
- **region gate**: Docker 拉取路径（`/v2/*` 与 `/<registry>/*`）经 `requestCountry()`（`request.cf.country` → `CF-IPCountry` 头兜底）判国家，非 CN 返回 429 `REGION_RESTRICTED`（Docker 风格错误体）；门控在 `recordProxyHit` 之前（429 不计数、不发上游请求）；GitHub 加速/静态/`/stats` 通道不受影响。测试 harness 的 `req()` 默认挂 `cf.country='CN'`（`init.cf=null` 表示无 cf），T13 覆盖境外/头兜底/fail-closed/第三方 registry/ping+auth/GitHub 不受影响
- **S3 redirect re-proxy**: intercepts 302/307 from AWS S3/CDN, re-proxies through Worker (critical for China access)
- **S3 header patching**: auto-adds `x-amz-content-sha256` + `x-amz-date` for S3 requests
- **Allowed hosts**: `ALLOWED_HOSTS` array controls which upstreams can be proxied |
- **Accept 头坑（运维排查用）**: gcr.io / ghcr.io 在请求 Accept 未覆盖 manifest 实际媒体类型时（如缺 OCI index）回 404（`MANIFEST_UNKNOWN` / "Accept header does not support ..."），并非仓库不存在或代理故障；docker daemon 始终发完整 Accept 集合，不受影响；用 curl 手测 manifest 须带全量媒体类型（docker manifest v1/v2 + list v1/v2 + OCI image + OCI index），否则会误判为 registry 链路坏

### Docker credential injection (optional)

Set these secrets on the Worker (Cloudflare dashboard → Settings → Variables and Secrets, or `wrangler secret put`) so anonymous pulls use one Docker Hub account's quota instead of the shared egress IP's anonymous limit:

| Env var | Purpose |
|---|---|
| `DOCKER_USERNAME` | Docker Hub username |
| `DOCKER_PASSWORD` | Docker Hub password |

- Auth priority: client's own Basic (`docker login`) > injected account > anonymous.
- Opt-in: unset ⇒ behavior identical to before (anonymous pulls).
- Credentials are read only from `env`; no credential literals anywhere in source.
- Credentials are used only against the Docker Hub token endpoint (`auth.docker.io`): injected/client Basic is never sent to third-party registry token endpoints (ghcr/quay etc. reject Hub credentials), so third-party pulls authenticate anonymously.
- The token realm (from upstream 401 `WWW-Authenticate`) is SSRF-validated against `ALLOWED_TOKEN_HOSTS`: only http/https and known Docker registry/auth domains are allowed.
- Optional `DOCKER_WINDOW_QUOTA` (overrides the 6h-window pull budget shown by the stats bar; default 200 = official free limit) is documented under Request statistics below.

### Request statistics (optional, private)

A Durable Object (`ProxyStats`, bound as `PROXY_STATS`) buckets requests per UTC day and per client public IP, so a private admin page can show **all** requesting IPs for the current day (with location) plus a 6-hour sliding-window quota bar matching Docker Hub's official enforcement model (free accounts: 200 pulls per rolling 6h, account-level).

| Piece | Where | Notes |
|---|---|---|
| `ProxyStats` DO class | `_worker.js` | Single global instance (`global-stats`); SQLite tables `ip_daily(date, ip, country, city, region, requests)` + `hub_events(ts)` (one row per account-attributed pull, ms timestamp); methods `record` / `day` / `reset`. (`day_totals` is a legacy table from an earlier revision — no longer written or read, kept undeleted for safe rollback.) |
| Counting | `recordProxyHit(request, env, ctx, hubPull)` | `ctx.waitUntil` on Docker + generic-proxy branches only (not static/`/v2/auth`/`/api/stats`); IP from `CF-Connecting-IP` (fallback `request.cf.connectingIP`); geo from `request.cf` (country/city/region — free & native, no external service) with `CF-IPCountry` header fallback; day bucket = UTC date; quota events (`hubPull`) fire only for account-attributed **manifest** requests — blobs/pings excluded because blobs are immutable sha256 with a 7-day edge cache (mostly never reach Hub) while manifests are never cached, so every counted event is a real origin fetch ≈ Docker's official pull accounting |
| `/api/stats` | Worker route | Returns `{date, quota, windowPulls, dayPulls, ips:[{ip,country,city,region,requests}]}` for the current UTC day; gated by `STATS_TOKEN` secret (header `X-Stats-Token` or `?token=`); 404 if wrong token, 503 if DO unbound |
| `/stats` page | `stats.html` | Private admin UI: 6h-window quota progress bar + full-day IP table (rank / IP / location / requests) with client-side filter; NOT linked in nav; token kept in `sessionStorage`, sent as a header |
| `STATS_TOKEN` | secret | Set via `wrangler secret put STATS_TOKEN` or dashboard; required for `/api/stats` |
| `DOCKER_WINDOW_QUOTA` | secret/var (optional) | Overrides the 6h-window pull budget shown by the bar; unset/invalid → default **200** (official free/Personal limit: 200 pulls per rolling 6h). Read only by `/api/stats`, never by the proxy path |

- Quota semantics: the bar's numerator (`windowPulls`) counts only **account-attributed manifest requests** — injected account configured (`DOCKER_USERNAME`+`DOCKER_PASSWORD`), client sent no `Authorization` of its own, target is `registry-1.docker.io`. Each match stores a millisecond event row in `hub_events`; `windowPulls` = events in the last 6h (exact sliding window), `dayPulls` = events since UTC midnight. Manifests are never edge-cached (every counted event really reaches Hub); blobs are excluded (7-day immutable cache — mostly never reach Hub and don't consume official pull quota); pings are excluded. A multi-arch pull records 2 events (index + platform manifest). Pulls using the client's own credentials, or anonymous pulls when no account is configured, are not counted. It is an estimate of account consumption via this proxy, not a live read from Docker Hub.
- Retention: `day()` prunes `ip_daily`/`hub_events` rows older than 7 days on each admin read.
- Privacy: raw client IPs appear only on the private page behind `STATS_TOKEN`; the page shell is public but carries no data without a valid token.
- DO model: **SQLite** (new model). Two hard requirements: (1) the free plan REQUIRES the `new_sqlite_classes` migration — the classic `new_classes` fails on free with `code 10097`; (2) the class MUST `extends DurableObject` (imported from `cloudflare:workers`) and call `super(ctx, env)` in the constructor — otherwise the DO does not support RPC and stub calls throw `does not support RPC` → 500. `ProxyStats` uses `this.ctx.storage.sql` (synchronous `exec(sql, ...bindings)`, `?` placeholders spread as args, `.toArray()` to read rows). Get the stub with `env.PROXY_STATS.get(env.PROXY_STATS.idFromName(STATS_DO_NAME))` (`.get()` needs a `DurableObjectId`, not a raw string). **DO instances are NOT recycled on Worker deploys** — an instance keeps running its original class code until evicted (can take days). When changing the DO class (schema/methods), bump the `STATS_DO_NAME` suffix (e.g. `global-stats-v2` → `global-stats-v3`) so the next call instantiates a fresh instance with the new code; old data ages out via the 7-day prune. Symptom of a stale instance: new response fields normalize to 0 (e.g. quota bar stuck at 0 while `ip_daily` counts fine). Note: the local test harness (`cf-proxy-test`) runs in Node, which has no `cloudflare:workers` module — it string-replaces that import with a stub `class DurableObject` before loading the worker; the DO's SQL statements are validated separately against real SQLite via `node:sqlite` (`test-do-sql.mjs`).

### JS class contracts

Shared JS (`main.js`) uses CSS class contracts:

- **Tabs**: Container must have class `tab-group`. Buttons must have `data-tab="<panel-id>"`. Panels must have `class="tab-panel"` and matching `id`.
- **Copy buttons**: Button must have class `copy-btn`. Its parent must have class `code-block` which contains a `<code>` child.

The `docker.js` tab switcher uses `docker-tab` / `docker-panel` classes (separate from generic tabs to avoid conflicts on the docker page).

### Design tokens

Custom Tailwind colors (set in `assets/js/layout.js`):

| Token | Value | Tailwind class |
|-------|-------|---------------|
| Page background | `#0F172A` | `bg-brand-bg` |
| Card background | `#1E293B` | `bg-brand-card` |
| Hover / border | `#334155` | `bg-brand-hover` `border-brand-border` |
| Primary text | `#F8FAFC` | `text-brand-text` |
| Muted text | `#94A3B8` | `text-brand-muted` |
| Accent (green) | `#22C55E` | `text-brand-accent` `bg-brand-accent` |
| Accent hover | `#16A34A` | `bg-brand-accent-hover` |

## Site configuration

The domain shown in page examples comes from the **Worker env var `DOMAIN`** (dashboard → Settings → Variables and Secrets; not a secret — a plain Text variable is fine). The Worker intercepts `GET /assets/js/config.js` and generates `window.CF_PROXY = { DOMAIN: ... }` at runtime (`JSON.stringify`-escaped; `env.DOMAIN` unset/blank → default `'example.com'`; `Cache-Control: no-store` so dashboard changes apply immediately). The repo's `assets/js/config.js` (`DOMAIN: ''`) is for local static preview only and is never served by a deployed Worker. Never commit real domains.

Frontend resolution chain: `CF_PROXY.DOMAIN || location.hostname` (`main.js` / `gh.js` / hero button). Served through the Worker, `DOMAIN` is always populated (at minimum `example.com`), so placeholder replacement always fires.

## Pre-delivery checks

- Dark mode only (no light mode support).
- `prefers-reduced-motion` is respected via CSS override in `assets/css/style.css`.
- Responsive breakpoints: default (mobile) → `sm:` (640px) → `md:` (768px) → `lg:` (1024px).
- Copy buttons show a green checkmark SVG for 2 seconds after copying.
- When deploying: Cloudflare Workers — the repo carries `wrangler.jsonc` (assets directory `./`, `ASSETS` binding, `PROXY_STATS` DO with SQLite migration); Workers Builds needs no build config, or deploy locally with `npx wrangler deploy`.
