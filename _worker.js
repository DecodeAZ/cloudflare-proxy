/**
 * Cloudflare Worker — 通用代理 + Docker Registry Mirror
 *
 * 路由规则：
 *   OPTIONS *                  → CORS 预检
 *   /v2/auth                   → Docker Hub 认证 token 端点
 *   /v2/ghcr.io/... 等          → daemon 风格第三方 registry（名称首段识别）
 *   /v2/...                    → Docker Registry → registry-1.docker.io
 *   /https://... /http://...   → 通用 URL 代理（git clone / wget）
 *   /<registry>/<path>         → 第三方 registry 手动路径（无 /v2/ 前缀）
 *   其他路径                     → Pages 静态资源
 */

// Cloudflare Workers 内置模块：DO 基类。RPC 必需——DO 类必须 extends DurableObject
// 才能被 stub 远程调用（否则 "does not support RPC" → 500）。
import { DurableObject } from "cloudflare:workers";

// ============================================================
// 配置
// ============================================================

const DOCKER_UPSTREAM = 'https://registry-1.docker.io';

const ALLOWED_HOSTS = [
  'github.com', 'api.github.com', 'raw.githubusercontent.com',
  'gist.github.com', 'gist.githubusercontent.com',
  'quay.io', 'gcr.io', 'k8s.gcr.io', 'registry.k8s.io',
  'ghcr.io', 'docker.cloudsmith.io', 'registry-1.docker.io',
  // Docker 认证服务器：改写 401 挑战的 realm 后，客户端 token 请求也走本代理
  'auth.docker.io', 'production.cloudflare.docker.com',
];

const DOCKER_REGISTRIES = new Set([
  'quay.io', 'gcr.io', 'k8s.gcr.io', 'registry.k8s.io',
  'ghcr.io', 'docker.cloudsmith.io', 'registry-1.docker.io',
]);

const STRIP_REQ_HEADERS = new Set([
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
  'cf-ew-via', 'x-forwarded-proto', 'x-real-ip', 'cdn-loop',
]);

const STRIP_RES_HEADERS = new Set([
  'content-security-policy', 'content-security-policy-report-only',
  'x-content-security-policy', 'x-webkit-csp',
]);

// 空 body 的 SHA-256，S3 需要
const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const MAX_REDIRECTS = 5;

// ============================================================
// 工具函数
// ============================================================

function isAmazonS3(url) {
  try { return new URL(url).hostname.includes('amazonaws.com'); } catch { return false; }
}

/**
 * SSRF 防护：判断主机是否为内网/私有/环回/保留地址。
 * 用于服务端发请求前的兜底拦截——即使目标来自重定向或响应头注入，
 * 也绝不放行内网地址。公网域名 / 公网 IP 返回 false。
 */
function isInternalHost(rawHost) {
  const host = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host.includes('%')) return true; // IPv6 带 zone 标识
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    // IPv4 字面量：环回 / 私有 / 链路本地 / CGNAT / 组播及保留
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (host.includes(':')) {
    // IPv6 字面量：环回 / 未指定 / 链路本地(fe80::) / ULA(fc00::/7)
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('fe80') || host.startsWith('fc') || host.startsWith('fd')) return true;
    return false;
  }
  return false;
}

function getAmzDate() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, -5) + 'Z';
}

/** 构建代理请求头：去掉 CF 私有头，替换 Host，S3 自动补 amz 头 */
function buildReqHeaders(request, targetUrl) {
  const targetHost = new URL(targetUrl).host;
  const h = new Headers();

  for (const [k, v] of request.headers) {
    if (STRIP_REQ_HEADERS.has(k.toLowerCase())) continue;
    if (k.toLowerCase() === 'host') { h.set('host', targetHost); continue; }
    h.set(k, v);
  }
  if (!h.has('host')) h.set('host', targetHost);

  // S3 需要这四个头，客户端可能不带
  if (isAmazonS3(targetUrl)) {
    h.set('x-amz-content-sha256', EMPTY_BODY_SHA256);
    h.set('x-amz-date', getAmzDate());
  } else {
    // 非 S3 去掉可能干扰的残留 amz 头
    h.delete('x-amz-content-sha256');
    h.delete('x-amz-date');
    h.delete('x-amz-security-token');
    h.delete('x-amz-user-agent');
  }
  return h;
}

/** CORS 预检 */
function corsPreflight() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, HEAD',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Max-Age': '86400',
    },
  });
}

/** 包装上游响应：加 CORS + 去敏感头 */
function wrapResponse(upstream) {
  const h = new Headers(upstream.headers);
  for (const name of STRIP_RES_HEADERS) h.delete(name);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, HEAD');
  h.set('Access-Control-Allow-Headers', '*');
  h.set('Access-Control-Expose-Headers', '*');
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: h,
  });
}

// ============================================================
// 边缘缓存策略（通过响应 Cache-Control 让 Cloudflare 边缘缓存）
// ============================================================

/**
 * 根据上游 URL 判断可缓存性，返回 Cache-Control 值；不可缓存返回 null。
 * 仅对 2xx GET 响应设置。注意：
 * - 只改 Cache-Control，不改内容类型等；
 * - 重定向链最终取到字节的那一跳会命中其真实 URL 的判断
 *   （Docker blob 经 S3 302 后路径里仍含 /blobs/sha256:）。
 */
function cacheControlFor(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname;
  const path = u.pathname;

  // Docker blob：sha256 寻址、内容不可变 → 强缓存 7 天
  if (/\/blobs\/sha256:[0-9a-f]{64}$/.test(path) || /\/sha256\/[0-9a-f]{2}\/[0-9a-f]{64}\/data$/.test(path)) {
    return 'public, max-age=604800, immutable';
  }
  // GitHub raw / gist 原始文件 → 1 小时（jsDelivr gh 为 raw 的 fallback 源，同口径）
  if (host === 'raw.githubusercontent.com' || host === 'gist.githubusercontent.com' || host === 'cdn.jsdelivr.net') {
    return 'public, max-age=3600';
  }
  // GitHub archive（tar/zip）与 release 附件、codeload → 1 小时
  if (host === 'codeload.github.com' || /\/releases\/download\//.test(path) || /\/archive\/.+\.(tar\.gz|tgz|zip)$/.test(path)) {
    return 'public, max-age=3600';
  }
  return null;
}

/**
 * raw 多源 fallback 的备用源换算：
 * raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}
 *   → cdn.jsdelivr.net/gh/{owner}/{repo}@{ref}/{path}
 * 仅 raw.githubusercontent.com 可换算（jsDelivr 不服务 gist）；非 raw 返回 null。
 */
function rawFallbackUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.hostname !== 'raw.githubusercontent.com') return null;
  const seg = u.pathname.split('/').filter(Boolean);
  if (seg.length < 4) return null;
  const [owner, repo, ref, ...rest] = seg;
  return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${rest.join('/')}`;
}

/** 请求国家码：优先 request.cf（边缘运行时注入），兜底 CF-IPCountry 头；取不到返回 null */
function requestCountry(request) {
  const c = request?.cf?.country;
  if (c) return String(c).toUpperCase();
  const h = request?.headers?.get?.('cf-ipcountry');
  return h ? String(h).toUpperCase() : null;
}

/** 区域限制响应（Docker 拉取仅服务中国大陆）：Docker 风格错误体 */
function regionDenied() {
  return new Response(JSON.stringify({
    errors: [{
      code: 'REGION_RESTRICTED',
      message: '本镜像仅向中国大陆 IP 提供 Docker 拉取服务；当前请求来源不在允许范围。',
    }],
  }), { status: 429, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

/** 包装响应；若该 URL 内容可缓存且返回 2xx，则加上边缘缓存头 */
function withCache(resp, url) {
  const wrapped = wrapResponse(resp);
  if (resp.status >= 200 && resp.status < 300) {
    const cc = cacheControlFor(url);
    if (cc) wrapped.headers.set('Cache-Control', cc);
  }
  return wrapped;
}

/**
 * Worker 层缓存：对不可变内容用 caches.default 直接命中，
 * 不依赖控制台 Cache Rules（命中后完全不再回源）。
 * 仅缓存 GET、无 Range 头、且 cacheControlFor 判定可缓存的 URL。
 */
async function serveCached(request, ctx, targetUrl, isDocker, injectedAuth, trusted = false) {
  const cc = cacheControlFor(targetUrl);
  const useCache = !!cc && request.method === 'GET' && !request.headers.has('Range');
  if (!useCache) return proxyWithAuth(targetUrl, request, isDocker, 0, injectedAuth, trusted);

  const cache = caches.default;
  // 缓存键按 URL + 客户端可接受编码：上游按 Accept-Encoding 返回 gzip 与否
  // 不同，不区分编码会把 gzip 响应投喂给不带编码头的客户端（curl/wget 解不开）
  const enc = request.headers.get('accept-encoding') || 'none';
  const keyUrl = new URL(request.url);
  keyUrl.searchParams.set('__ae', enc);
  const key = new Request(keyUrl, { method: 'GET' });

  const hit = await cache.match(key);
  if (hit) {
    const h = new Headers(hit.headers);
    h.set('X-CF-Worker-Cache', 'HIT');
    return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers: h });
  }

  const resp = await proxyWithAuth(targetUrl, request, isDocker, 0, injectedAuth, trusted);
  if (resp.status === 200) {
    const forCache = resp.clone();
    forCache.headers.set('X-CF-Worker-Cache', 'HIT'); // 存入副本带标记，便于观测命中
    // caches.default 对 Vary:*、206 等会异步抛错；缓存失败不影响正常响应
    ctx.waitUntil(cache.put(key, forCache).catch(() => {}));
    resp.headers.set('X-CF-Worker-Cache', 'MISS');
  }
  return resp;
}

// ============================================================
// 防滥用
// ============================================================

/** 常见扫描器/爬虫 UA（不拦截 curl/wget/git/docker 等正常客户端） */
const BLOCKED_UAS = /(?:zgrab|masscan|nuclei|sqlmap|netcraft|nmap|censys|scanner|paloaltonetworks|netdatasysteme)/i;

/** 拦截枚举类接口，防止被索引/刷量 */
function isBlockedPath(pathname) {
  return pathname === '/v2/_catalog' || /^\/https?:\/\/[^/]+\/v2\/_catalog/i.test(pathname);
}

// ============================================================
// Docker Auth Token
// ============================================================

/**
 * 从 env 注入的 Docker Hub 账号构造 Basic 认证头（控制台 Variables/Secrets 设置）。
 * 只从 env 读取，源码不写任何凭据字面量；未配置时返回 null（保持匿名行为，opt-in）。
 */
function buildDockerBasicAuth(env) {
  const user = env?.DOCKER_USERNAME;
  const pass = env?.DOCKER_PASSWORD;
  if (!user || !pass) return null;
  // UTF-8 安全 base64：btoa 仅支持 Latin-1，先按字节编码
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return 'Basic ' + btoa(bin);
}

/**
 * 取 token 的凭据优先级：客户端自带 Basic（docker login）> env 注入账号 > 匿名。
 * 只认 Basic——Bearer 无法用来换新 token。
 */
function resolveDockerAuth(request, injectedAuth) {
  const clientAuth = request?.headers.get('Authorization');
  if (clientAuth && /^Basic /i.test(clientAuth)) return clientAuth;
  return injectedAuth || null;
}

// token 端点主机白名单：Docker Hub 认证服务器 + 各受支持 registry 自身的 token 端点。
// realm 来自上游 401 响应头（不可信数据），用白名单而非黑名单，杜绝 SSRF 打内网。
const ALLOWED_TOKEN_HOSTS = new Set([
  'auth.docker.io',
  ...DOCKER_REGISTRIES, // registry-1.docker.io / ghcr.io / quay.io / gcr.io / k8s.gcr.io / registry.k8s.io / docker.cloudsmith.io
]);

/** 解析 WWW-Authenticate 并拿 token（各属性独立解析，不依赖顺序）
 * scopeOverride：第三方 registry 的挑战 scope 不可信（ghcr/gcr 均观测到污染），
 * 由调用方从目标路径重建；Hub 仍用挑战自带 scope */
async function fetchDockerToken(wwwAuth, request, injectedAuth, scopeOverride = null) {
  const realm = wwwAuth.match(/realm="([^"]+)"/)?.[1];
  if (!realm) return null;

  let tokenUrl;
  try { tokenUrl = new URL(realm); } catch { return null; }

  // SSRF 防护——对即将 fetch 的目标内联校验：realm 来自上游 401 响应头（不可信），
  // 仅放行 http/https 且主机命中已知 Docker registry/认证域白名单 ALLOWED_TOKEN_HOSTS；
  // 其余（内网/私有/环回/未列域名）一律拒绝，杜绝被引导访问内网。
  const host = tokenUrl.hostname.toLowerCase();
  if ((tokenUrl.protocol !== 'http:' && tokenUrl.protocol !== 'https:')
      || isInternalHost(host)
      || !ALLOWED_TOKEN_HOSTS.has(host)) {
    return null;
  }

  const service = wwwAuth.match(/service="([^"]*)"/)?.[1] || 'registry.docker.io';
  const scope = scopeOverride || wwwAuth.match(/scope="([^"]*)"/)?.[1] || '';
  tokenUrl.searchParams.set('service', service);
  if (scope) tokenUrl.searchParams.set('scope', scope);

  // 凭据优先级：客户端自带 Basic > env 注入账号 > 匿名；
  // 但仅对 Hub token 端点生效——Docker Hub 凭据发给 ghcr/quay 等第三方
  // registry 的 token 端点会被拒绝（401/403），第三方一律匿名取 token
  const headers = { Accept: 'application/json' };
  const auth = host === 'auth.docker.io' ? resolveDockerAuth(request, injectedAuth) : null;
  if (auth) headers.Authorization = auth;

  try {
    const res = await fetch(tokenUrl.href, { headers });
    if (!res.ok) return null;
    const data = await res.json();
    return data.token || data.access_token || null;
  } catch {
    return null;
  }
}

/**
 * 把 401 挑战里的 realm 改写为本代理域名下的纯路径 /v2/auth，
 * 否则客户端会直连 auth.docker.io——国内直连会超时。
 * realm 必须是纯路径形式（不用 /https://host 嵌套），daemon 对嵌套 URL 的
 * realm 解析兼容性差，会导致认证流程中断（收到挑战后不去取 token）。
 */
function rewriteAuthChallenge(resp, request) {
  const www = resp.headers.get('WWW-Authenticate');
  if (!www) return resp;
  let rewritten;
  try {
    const origin = new URL(request.url).origin;
    rewritten = www.replace(/realm="([^"]+)"/, (_, realm) => {
      let u;
      try { u = new URL(realm); } catch { return _; }
      // 所有 registry（auth.docker.io / ghcr.io / quay.io …）的 realm 一律改写为
      // 本代理 /v2/auth 并携带原始 realm：国内客户端直连这些认证服务器常不通，
      // daemon 直连取 token 会失败；/v2/auth 按 realm 参数分发到对应 token 端点
      //（白名单校验见 auth 端点处理器），daemon 追加的 service/scope 原样透传
      return `realm="${origin}/v2/auth?realm=${encodeURIComponent(u.href)}"`;
    });
  } catch {
    return resp;
  }
  const h = new Headers(resp.headers);
  h.set('WWW-Authenticate', rewritten);
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

// ============================================================
// 核心代理（带 token 重试 + S3 重定向反代）
// ============================================================

async function proxyWithAuth(targetUrl, request, isDocker, redirectCount = 0, injectedAuth = null, trusted = false) {
  if (redirectCount > MAX_REDIRECTS) {
    return new Response('Too many redirects', { status: 508 });
  }

  // SSRF 防护：首跳（redirectCount===0）目标必须落在允许主机白名单内；
  // 所有目标（含重定向递归）一律拒绝内网/私有/环回/保留地址。
  let targetHost;
  try { targetHost = new URL(targetUrl).hostname.toLowerCase(); } catch (_) {
    return new Response('Bad target', { status: 400 });
  }
  // trusted=true 仅用于内部构造的 fallback 源（rawFallbackUrl 固定模板），
  // 跳过面向用户的 ALLOWED_HOSTS 门控；内网/保留地址检查一律不豁免
  if (isInternalHost(targetHost)
      || (redirectCount === 0 && !trusted && !ALLOWED_HOSTS.includes(targetHost))) {
    return new Response('Forbidden', { status: 403 });
  }

  // 带 body 的请求体只能消费一次：入口处克隆一份，
  // 供 401 token 重试与重定向跳转发使用（docker push 等场景）。
  // 递归重定向时原始 body 可能已被消费，clone 会抛错，降级为不带 body
  let resend = null;
  if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
    try { resend = request.clone(); } catch (_) { /* body 已消费 */ }
  }

  const headers = buildReqHeaders(request, targetUrl);

  const upstream = await fetch(targetUrl, {
    method: request.method,
    headers,
    body: request.body,
    redirect: 'manual', // 关键：手动处理重定向
  });

  // ===== Docker 401 → 拿 token 重试 =====
  if (isDocker && upstream.status === 401) {
    const wwwAuth = upstream.headers.get('WWW-Authenticate');
    // 第三方 registry 挑战 scope 不可信（ghcr 见 Basic 回 bogus scope、gcr 匿名也污染
    // repo scope），一律从目标路径重建 repository:<repo>:pull；Hub 用挑战自带 scope
    let scopeOverride = null;
    if (wwwAuth) {
      const th = new URL(targetUrl).hostname;
      if (th !== 'registry-1.docker.io' && th !== 'auth.docker.io') {
        const mRepo = new URL(targetUrl).pathname.match(/^\/v2\/(.+?)\/(?:manifests|blobs)\//);
        if (mRepo) scopeOverride = `repository:${mRepo[1]}:pull`;
      }
    }
    const token = wwwAuth ? await fetchDockerToken(wwwAuth, request, injectedAuth, scopeOverride) : null;
    if (token) {
      const authHeaders = buildReqHeaders(request, targetUrl);
      authHeaders.set('Authorization', `Bearer ${token}`);
      const retry = await fetch(targetUrl, {
        method: request.method,
        headers: authHeaders,
        body: resend ? resend.body : null,
        redirect: 'manual',
      });
      // 重试仍 401：改写挑战 realm 走本代理，避免客户端直连认证服务器
      if (retry.status === 401) return rewriteAuthChallenge(wrapResponse(retry), request);
      // 匿名配额耗尽（429）：返回 401 挑战，促使客户端带登录凭据重试，
      // 避免 daemon 静默回退到被墙的 registry-1.docker.io（仅 Docker Hub 有匿名限流）
      if (retry.status === 429 && !request.headers.has('Authorization')
          && new URL(targetUrl).hostname === 'registry-1.docker.io') {
        return rewriteAuthChallenge(wrapResponse(upstream), request);
      }
      // 重试结果必须走与首次响应相同的重定向/缓存处理：
      // 否则 blob 请求 307 到 S3/CDN 的地址会被直接透出，国内客户端无法跟随
      return processUpstream(retry, targetUrl, request, null, isDocker, redirectCount, injectedAuth);
    }
    // token 拿不到：返回 401，但把 realm 改写为走本代理
    return rewriteAuthChallenge(wrapResponse(upstream), request);
  }

  return processUpstream(upstream, targetUrl, request, resend, isDocker, redirectCount, injectedAuth);
}

/**
 * 上游响应后处理：429 引导登录、重定向反代、缓存包装。
 * resend 为未消费的请求体克隆（无 body 或已被重试用掉时传 null）。
 */
async function processUpstream(resp, targetUrl, request, resend, isDocker, redirectCount, injectedAuth) {
  // ===== Docker Hub 匿名配额直接 429（无前置 401）→ 合成 401 挑战引导登录 =====
  // 仅 Docker Hub 有匿名拉取限流；其他 registry 的 429 原样透传
  if (isDocker && resp.status === 429 && !request.headers.has('Authorization')
      && new URL(targetUrl).hostname === 'registry-1.docker.io') {
    const mRepo = new URL(targetUrl).pathname.match(/^\/v2\/(.+?)\/(?:manifests|blobs)\//);
    if (mRepo) {
      const origin = new URL(request.url).origin;
      return new Response('{"errors":[{"code":"UNAUTHORIZED","message":"authentication required"}]}', {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer realm="${origin}/v2/auth",service="registry.docker.io",scope="repository:${mRepo[1]}:pull"`,
        },
      });
    }
  }

  // ===== S3 / CDN / GitHub 重定向 → 重新代理（含 301/308，git clone 常见）=====
  if ([301, 302, 303, 307, 308].includes(resp.status)) {
    const location = resp.headers.get('Location');
    if (location) {
      const redirUrl = new URL(location, targetUrl).href;
      // SSRF 防护：重定向目标拒绝内网/私有地址（公网 CDN/S3/GitHub 资产正常放行）
      if (isInternalHost(new URL(redirUrl).hostname)) {
        return new Response('Forbidden', { status: 403 });
      }
      const redirHeaders = buildReqHeaders(request, redirUrl);
      // 带回上游给的 Authorization（如果有的话）
      const upstreamAuth = resp.headers.get('Authorization');
      if (upstreamAuth) redirHeaders.set('Authorization', upstreamAuth);

      const redirResp = await fetch(redirUrl, {
        method: request.method,
        headers: redirHeaders,
        body: request.method === 'GET' || request.method === 'HEAD' ? null : (resend ? resend.body : null),
        redirect: 'manual',
      });

      // 如果还是重定向，递归（redirectCount 递增防止死循环）
      if ([301, 302, 303, 307, 308].includes(redirResp.status)) {
        const nextLocation = redirResp.headers.get('Location');
        if (nextLocation) {
          return proxyWithAuth(new URL(nextLocation, redirUrl).href, request, isDocker, redirectCount + 1, injectedAuth);
        }
      }
      return withCache(redirResp, redirUrl);
    }
  }

  return withCache(resp, targetUrl);
}

// ============================================================
// Docker 路径解析
// ============================================================

/**
 * 仅识别两种 Docker 路径（Docker daemon 实际发出的请求格式）：
 *   /v2/library/nginx/...         → Docker Hub registry mirror
 *   /ghcr.io/user/image/...       → 第三方 registry
 * 不做"单段 = library/xxx"的猜测，避免把 /gh、/docs 等静态页面路径误判为镜像名。
 */
function parseDockerPath(pathname, search) {
  if (pathname.startsWith('/v2/')) {
    // daemon 风格第三方 registry：docker pull 你的域名/ghcr.io/owner/img 时，
    // daemon 实际请求 /v2/ghcr.io/owner/img/...，按名称首段改路由到对应 registry，
    // 否则会被当成 Docker Hub 仓库名（ghcr.io/owner/img）发到 Hub 导致 404/401
    const mThird = pathname.match(/^\/v2\/([^/]+)(\/.+)$/);
    if (mThird && DOCKER_REGISTRIES.has(mThird[1]) && mThird[1] !== 'registry-1.docker.io') {
      return {
        targetUrl: `https://${mThird[1]}/v2${mThird[2]}${search || ''}`,
        isDocker: true,
        stripAuth: true,
      };
    }
    return {
      targetUrl: DOCKER_UPSTREAM + pathname + (search || ''),
      isDocker: true,
    };
  }

  const parts = pathname.split('/').filter(Boolean);
  if (parts.length === 0) return null;

  if (DOCKER_REGISTRIES.has(parts[0])) {
    const host = parts[0];
    const imagePath = parts.slice(1).join('/');
    return {
      targetUrl: `https://${host}/v2/${imagePath}`,
      isDocker: true,
      stripAuth: host !== 'registry-1.docker.io',
    };
  }

  return null;
}

// ============================================================
// 请求统计（Durable Object）— 供私有管理页 /stats 使用
// ============================================================

// DO 实例命名：旧实例不随 Worker 更新回收（可能长期运行旧类代码），
// 变更 DO 类代码/Schema 时 bump 此后缀，强制下次调用实例化新代码
// （旧数据随 7 天滚动裁剪自然淘汰）
const STATS_DO_NAME = 'global-stats-v2';

/**
 * 单个全局 DO 实例：按天（UTC）统计**当天所有**请求公网 IP 及次数，并累计
 * 当日"账号归因"的 Docker Hub 拉取数（客户端未带凭据、由代理用注入账号完成
 * 的 registry-1.docker.io 拉取——这部分消耗账号的官方每日配额）。
 * SQLite 模型（免费方案：new_sqlite_classes + extends DurableObject）：
 *   ip_daily(date, ip, country, city, region, requests)  每 IP 每天一行
 *   hub_events(ts)                                       每次账号归因拉取一行（毫秒时间戳）
 * Docker Hub 官方强制口径为 6 小时滑动窗口（免费账户 200 次/6h，账户级）；
 * windowPulls（近 6h）/ dayPulls（当日 UTC）由事件明细在读取时 COUNT 得出，
 * 精确无分桶近似。record() 单 RPC 完成两类写入；day() 供管理页读取某天
 * 全量数据，并在低频读取处裁剪 7 天前的数据。计数经 ctx.waitUntil 异步，
 * 不阻塞代理主路径。（day_totals 为旧版遗留表，不再写入/读取，保留不删）
 */
export class ProxyStats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ip_daily (
        date TEXT NOT NULL,
        ip TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (date, ip)
      )`);
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS hub_events (ts INTEGER NOT NULL)');
  }

  /** 某 IP 当天请求 +1（upsert 并补全地理信息）；hubPull 为真时记录一次账号归因拉取事件（毫秒时间戳） */
  async record(ip, date, country, city, region, hubPull) {
    if (!ip || ip === 'unknown' || !date) return;
    const sql = this.ctx.storage.sql;
    sql.exec(`
      INSERT INTO ip_daily (date, ip, country, city, region, requests)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(date, ip) DO UPDATE SET
        requests = requests + 1,
        country  = CASE WHEN excluded.country <> '' THEN excluded.country ELSE country END,
        city     = CASE WHEN excluded.city <> '' THEN excluded.city ELSE city END,
        region   = CASE WHEN excluded.region <> '' THEN excluded.region ELSE region END`,
      date, ip, country || '', city || '', region || '');
    if (hubPull) {
      sql.exec('INSERT INTO hub_events (ts) VALUES (?)', Date.now());
    }
  }

  /**
   * 某天全量：{ date, ips:[{ip,country,city,region,requests}], windowPulls, dayPulls }。
   * windowPulls = 近 6 小时账号归因拉取数（滑动窗口，对齐 Docker Hub 官方强制口径）；
   * dayPulls = 该日（UTC）账号归因拉取合计。顺带裁剪 7 天前数据。
   */
  async day(date) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec('DELETE FROM ip_daily WHERE date < ?', new Date(now - 7 * 86400000).toISOString().slice(0, 10));
    sql.exec('DELETE FROM hub_events WHERE ts < ?', now - 7 * 86400000);
    const ips = sql.exec(
      'SELECT ip, country, city, region, requests FROM ip_daily WHERE date = ? ORDER BY requests DESC, ip ASC',
      date).toArray();
    const w = sql.exec('SELECT COUNT(*) AS c FROM hub_events WHERE ts >= ?', now - 6 * 3600 * 1000).toArray();
    const dayStart = Date.parse(date + 'T00:00:00.000Z');
    const d = sql.exec('SELECT COUNT(*) AS c FROM hub_events WHERE ts >= ? AND ts < ?',
      dayStart, dayStart + 86400000).toArray();
    return {
      date, ips,
      windowPulls: w.length ? w[0].c : 0,
      dayPulls: d.length ? d[0].c : 0,
    };
  }

  async reset() {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM ip_daily');
    sql.exec('DELETE FROM hub_events');
  }
}

/**
 * 代理命中异步计数（不阻塞响应）；DO 未绑定或取不到 IP 时静默跳过。
 * hubPull：本次命中是否为"账号归因"的 Docker Hub 拉取（客户端未带凭据、
 * 由代理注入账号完成），用于 6h 滑动窗口 / 当日配额消耗统计。
 */
function recordProxyHit(request, env, ctx, hubPull = false) {
  const ip = request.headers.get('CF-Connecting-IP') || request.cf?.connectingIP;
  if (!ip || ip === 'unknown' || !env.PROXY_STATS) return;
  const cf = request.cf || {};
  // Cloudflare 原生免费地理信息：country/city/region；country 兜底 CF-IPCountry 头
  const country = cf.country || request.headers.get('CF-IPCountry') || '';
  const date = new Date().toISOString().slice(0, 10); // UTC 日分桶，与官方限速口径一致
  try {
    ctx.waitUntil(env.PROXY_STATS.get(env.PROXY_STATS.idFromName(STATS_DO_NAME))
      .record(ip, date, country, cf.city || '', cf.region || '', !!hubPull)
      .catch(() => {}));
  } catch (_) { /* 统计失败绝不影响代理主流程 */ }
}

// ============================================================
// 主入口
// ============================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname, search } = url;

    // env 注入的 Docker Hub 账号（控制台 Variables/Secrets 配置）；未配置返回 null（保持匿名，opt-in）
    const injectedAuth = buildDockerBasicAuth(env);

    if (request.method === 'OPTIONS') return corsPreflight();

    // —— 防滥用：扫描器 UA 与枚举接口 ——
    if (BLOCKED_UAS.test(request.headers.get('User-Agent') || '')) {
      return new Response('Forbidden\n', { status: 403 });
    }
    if (isBlockedPath(pathname)) {
      return new Response('Forbidden\n', { status: 403 });
    }

    // —— 私有管理页数据端点：当天（UTC）所有请求公网 IP + 近 6 小时账号拉取（需 STATS_TOKEN，失败返回 404 不暴露存在）——
    if (pathname === '/api/stats') {
      const token = request.headers.get('X-Stats-Token') || url.searchParams.get('token') || '';
      if (!env.STATS_TOKEN || token !== env.STATS_TOKEN) {
        return new Response('Not Found', { status: 404 });
      }
      if (!env.PROXY_STATS) {
        return new Response(JSON.stringify({ error: 'stats not configured' }), {
          status: 503, headers: { 'Content-Type': 'application/json' },
        });
      }
      const date = new Date().toISOString().slice(0, 10);
      // 窗口配额（DOCKER_WINDOW_QUOTA，可选）：默认取 Docker Hub 官方免费账户 200 次/6h
      const quotaRaw = Number(env.DOCKER_WINDOW_QUOTA);
      const quota = Number.isFinite(quotaRaw) && quotaRaw > 0 ? Math.floor(quotaRaw) : 200;
      const data = await env.PROXY_STATS.get(env.PROXY_STATS.idFromName(STATS_DO_NAME)).day(date);
      // 字段缺省归一为 0：部署后旧实例（旧代码）未被回收时 day() 返回旧形态的兜底
      return new Response(JSON.stringify({
        date, quota,
        windowPulls: Number(data.windowPulls) || 0,
        dayPulls: Number(data.dayPulls) || 0,
        ips: data.ips || [],
      }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    // —— 区域限制：Docker 拉取（ping/auth/manifest/blob 与第三方 registry 手动形态）
    // 仅服务中国大陆 IP，其余 429；GitHub 加速通道不受影响。
    // 国家不可识别时 fail-closed（按非国内处理）；门控在 recordProxyHit 之前，429 不计数。
    const seg0 = pathname.split('/')[1] || '';
    if ((pathname.startsWith('/v2/') || DOCKER_REGISTRIES.has(seg0)) && requestCountry(request) !== 'CN') {
      return regionDenied();
    }

    // —— Docker v2 ping：无凭据时必须返回 401 挑战 ——
    // daemon 只在 ping 响应中学习认证方式；若 ping 返回 200，daemon 认为
    // 无需认证，后续 manifest 的 401 会被当作终态错误（不会去取 token）。
    if (pathname === '/v2/' && !request.headers.has('Authorization')) {
      const origin = new URL(request.url).origin;
      return new Response('{"errors":[{"code":"UNAUTHORIZED","message":"authentication required"}]}', {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'Docker-Distribution-Api-Version': 'registry/2.0',
          'WWW-Authenticate': `Bearer realm="${origin}/v2/auth",service="registry.docker.io"`,
        },
      });
    }

    // —— Docker 认证端点：401 挑战的 realm 指向 /v2/auth（携带原始 realm 参数）——
    // daemon 会追加 ?service=...&scope=...（可能带 Basic 凭据）；按 realm 参数分发到
    // 对应 registry 的 token 端点（无 realm 参数时默认 Hub），service/scope 原样透传。
    // 凭据优先级：daemon 自带 Basic（docker login）> env 注入账号 > 匿名；
    // 但仅对 Hub token 端点生效——Hub 凭据对 ghcr/quay 等一律被拒，第三方匿名取 token，
    // 入站 Basic（daemon 为镜像主机存的 Hub 凭据）在第三方路由上必须剥除
    if (pathname === '/v2/auth') {
      const params = new URLSearchParams(search || '');
      const realmParam = params.get('realm');
      let tokenTarget = 'https://auth.docker.io/token';
      let isHub = true;
      if (realmParam) {
        let ru = null;
        try { ru = new URL(realmParam); } catch (_) { /* 解析失败按拒绝处理 */ }
        const rh = ru ? ru.hostname.toLowerCase() : '';
        // SSRF 防护同 fetchDockerToken：仅 http/https + 白名单 + 非内网/保留地址
        if (!ru || (ru.protocol !== 'http:' && ru.protocol !== 'https:')
            || isInternalHost(rh) || !ALLOWED_TOKEN_HOSTS.has(rh)) {
          return new Response('{"errors":[{"code":"DENIED","message":"realm not allowed"}]}', {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        tokenTarget = ru.href;
        isHub = rh === 'auth.docker.io';
      }
      const h = new Headers(request.headers);
      if (!isHub) h.delete('Authorization');
      else if (injectedAuth && !request.headers.has('Authorization')) h.set('Authorization', injectedAuth);
      const qs = new URLSearchParams();
      const svc = params.get('service');
      const scope = params.get('scope');
      if (svc) qs.set('service', svc);
      if (scope) qs.set('scope', scope);
      const target = tokenTarget + (qs.toString() ? (tokenTarget.includes('?') ? '&' : '?') + qs.toString() : '');
      const authReq = new Request(request, { headers: h });
      return proxyWithAuth(target, authReq, true, 0, isHub ? injectedAuth : null);
    }

    // —— Docker 路径 ——
    const docker = parseDockerPath(pathname, search);
    if (docker) {
      // 账号归因的 Hub 拉取配额计数——对齐 Docker Hub 官方口径（仅计 manifest）：
      // - manifest 请求永不进边缘缓存，每计一次都是真实回源 ≈ 官方拉取计数；
      // - blob 按 sha256 不可变强缓存 7 天，大多不回源、不耗官方配额，不计；
      // - ping（/v2/）不耗拉取配额，不计；未注入账号时拉取为匿名，不计
      const hubTarget = new URL(docker.targetUrl);
      const hubPull = !!injectedAuth
        && !request.headers.has('Authorization')
        && hubTarget.hostname === 'registry-1.docker.io'
        && /\/manifests\//.test(hubTarget.pathname);
      recordProxyHit(request, env, ctx, hubPull);
      // 第三方 registry 首跳剥除入站 Authorization：daemon 为镜像主机存的 Basic 是
      // Hub 凭据，ghcr 等见到 Basic 会回 bogus scope（repository:user/image:pull）的
      // 挑战，导致 token scope 失配、401 死循环；匿名首跳才是正确姿势
      let dockerReq = request;
      if (docker.stripAuth && request.headers.has('Authorization')) {
        const dh = new Headers(request.headers);
        dh.delete('Authorization');
        dockerReq = new Request(request, { headers: dh });
      }
      return serveCached(dockerReq, ctx, docker.targetUrl, docker.isDocker, injectedAuth);
    }

    // —— 通用 URL 代理 (/https://github.com/...) ——
    // 注意：Cloudflare 边缘会对 URL 做规范化，把路径里的 "//" 折叠成 "/"，
    // Worker 实际可能收到 /https:/github.com/...，这里用 \/+ 同时兼容两种形态
    const protoMatch = pathname.match(/^\/(https?):\/+(.+)$/i);
    if (protoMatch) {
      const targetUrl = `${protoMatch[1].toLowerCase()}://${protoMatch[2]}${search || ''}`;
      // 目标域名不在白名单里就拒绝
      try {
        const targetHost = new URL(targetUrl).hostname;
        if (!ALLOWED_HOSTS.includes(targetHost)) {
          return new Response(`Error: domain "${targetHost}" not allowed.\n`, { status: 400 });
        }
      } catch {
        return new Response('Error: invalid target URL.\n', { status: 400 });
      }
      recordProxyHit(request, env, ctx);
      const resp = await serveCached(request, ctx, targetUrl, false, injectedAuth);
      // 多源 fallback：raw 上游 5xx/429 时切 jsDelivr gh CDN（仅 GET 无 Range，避免字节错位）
      if ((resp.status >= 500 || resp.status === 429)
          && request.method === 'GET' && !request.headers.has('Range')) {
        const altUrl = rawFallbackUrl(targetUrl);
        if (altUrl) {
          const altResp = await serveCached(request, ctx, altUrl, false, injectedAuth, true);
          // 仅接受 fallback 源的 2xx/3xx；其 404（如 jsDelivr 大小超限）不掩盖主源错误
          if (altResp.status >= 200 && altResp.status < 400) return altResp;
        }
      }
      return resp;
    }

    // —— 站点配置动态生成：注入 Worker 环境变量 DOMAIN（未设置/空白默认 example.com）——
    // 部署时该端点覆盖仓库里的静态 config.js；JSON.stringify 转义防注入；
    // no-store 保证控制台改变量后立即生效
    if (pathname === '/assets/js/config.js') {
      const raw = String(env.DOMAIN ?? '').trim();
      const domain = raw || 'example.com';
      return new Response(`window.CF_PROXY = { DOMAIN: ${JSON.stringify(domain)} };\n`, {
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    // —— 静态资源 ——
    try {
      const assetsResp = await env.ASSETS.fetch(request);
      // 如果路径不含扩展名，且 ASSETS 返回了 404，尝试追加 .html
      if (assetsResp.status === 404 && !pathname.includes('.')) {
        const htmlUrl = new URL(request.url);
        htmlUrl.pathname = pathname + '.html';
        const htmlResp = await env.ASSETS.fetch(new Request(htmlUrl, request));
        if (htmlResp.status !== 404) return htmlResp;
      }
      return assetsResp;
    } catch (_) {
      return new Response('Not Found', { status: 404 });
    }
  },
};
