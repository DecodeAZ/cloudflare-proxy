# Cloudflare Proxy — GitHub/Docker 加速站

基于 Cloudflare Workers（静态资源 + `_worker.js` 代理）的自建加速代理：GitHub Clone/Release/Raw 下载加速、Docker Hub 镜像代理，兼容 GHCR / Quay / GCR 等第三方 Registry。零构建、零依赖、免费部署。

## 功能特性

| 能力 | 说明 |
|------|------|
| GitHub 加速 | `git clone`、Release 附件、Raw 文件、Archive 归档，通过 `/https://github.com/...` 路径代理 |
| Docker 镜像 | Registry Mirror 方式代理 Docker Hub；`docker pull 你的域名/nginx` 单次拉取 |
| 多 Registry | 自动识别 `ghcr.io`、`quay.io`、`gcr.io`、`registry.k8s.io` 等，无需单独配置 |
| 自动鉴权 | 拦截 401 挑战 → 获取 Bearer Token → 自动重试；支持 `docker login` 透传账号配额，规避匿名限流；所有 registry 的 401 realm 改写走本代理取 token（ghcr 等无需直连认证服务器），第三方 registry 匿名鉴权 |
| 账号配额注入 | 可选设置 `DOCKER_USERNAME` / `DOCKER_PASSWORD`：匿名拉取改走部署者账号配额（官方免费档 200 次/6h）；客户端自带凭据时优先用客户端的 |
| 请求统计 | 可选：`/stats` 私有页（`STATS_TOKEN` 保护）——当天全部请求公网 IP（含归属地）+ 6 小时滑动窗口配额余量进度条 |
| S3 反代 | 拦截 302/307 重定向到 AWS S3 的响应并重新代理，解决国内直连 S3 慢的问题 |
| 边缘缓存 | Docker blob 缓存 7 天、GitHub raw/archive 缓存 1 小时，命中后不回源 |
| 多源回退 | raw 文件上游 5xx/429 自动切换 jsDelivr gh CDN；回退源仅接受 2xx/3xx，不掩盖主源错误 |
| 区域限制 | Docker 拉取仅服务中国大陆 IP（`request.cf` 国家码、`CF-IPCountry` 兜底），其余 429；GitHub 加速不受影响 |
| 防滥用 | 拦截扫描器 UA，屏蔽 `/v2/_catalog` 枚举接口；出站 SSRF 防护（仅 http/https，拒绝内网/私有/保留地址） |

## 快速使用

部署后，把目标地址拼在加速域名后面：

```bash
# Git Clone
git clone https://你的域名/https://github.com/user/repo.git

# 下载 Release
wget https://你的域名/https://github.com/user/repo/releases/download/v1.0/file.zip

# Docker 拉取（单次）
docker pull 你的域名/library/nginx:latest
```

Docker 常驻加速：修改 `/etc/docker/daemon.json` 添加 `"registry-mirrors": ["https://你的域名"]` 后重启 Docker。

## 部署（Cloudflare Workers，约 5 分钟）

1. Fork 本仓库：[github.com/DecodeAZ/cloudflare-proxy](https://github.com/DecodeAZ/cloudflare-proxy)
2. Cloudflare Dashboard → Workers & Pages → 创建 → Workers → 连接 Git（Workers Builds），选中 Fork 的仓库——仓库自带 `wrangler.jsonc`（静态资源托管 + 代理 Worker + 可选统计 Durable Object），无需构建配置
3. 也可以用 Wrangler 命令行本地部署：

```bash
npx wrangler deploy
```

4. 在 Worker → Settings → Variables and Secrets 设置变量 `DOMAIN` = 你的加速域名——Worker 运行时动态生成 `assets/js/config.js`，页面示例的占位域名自动替换，改动即时生效无需重新部署；未设置时默认显示 `example.com`（仓库内 `assets/js/config.js` 仅供本地预览，勿提交真实域名）
5. （可选）设置 secrets：`npx wrangler secret put STATS_TOKEN`（统计页口令）、`DOCKER_USERNAME` / `DOCKER_PASSWORD`（账号配额注入）、`DOCKER_WINDOW_QUOTA`（6h 窗口配额，默认 200）
6. （可选）绑定自定义域名：Worker → Settings → Domains & Routes → 添加自定义域

## 项目结构

```
_worker.js            Worker：代理路由、Docker 鉴权、S3 反代、缓存、防滥用、请求统计
stats.html            私有统计页（/stats，STATS_TOKEN 保护，不挂导航）
wrangler.jsonc        Worker 配置：静态资源 + PROXY_STATS Durable Object（SQLite 迁移）
index.html            首页（功能介绍、快速上手、FAQ）
gh.html               GitHub 加速页（代理链接生成器）
docker.html           Docker 加速页（各 OS 配置教程）
docs.html             部署文档页
assets/js/config.js   站点域名配置
assets/js/layout.js   公共布局（Tailwind 配置、导航栏、页脚，JS 注入）
assets/js/main.js     公共逻辑（占位域名替换、标签页、复制按钮）
assets/js/gh.js       GitHub 页链接生成逻辑
assets/js/docker.js   Docker 页系统标签切换
```

## 常见问题

- **收费吗？** 不收费。Workers 免费计划每日 10 万次请求，个人使用足够。
- **Docker 拉取报 429 / TOOMANYREQUESTS？** Docker Hub 对匿名拉取限流（100 次/6 小时）且所有用户共享代理出口 IP。执行 `docker login 你的域名` 用自己的 Docker Hub 账号登录一次即可改用个人配额（免费账户 200 次/6 小时）；部署者也可在服务端注入账号（`DOCKER_USERNAME` / `DOCKER_PASSWORD`），让所有匿名拉取走该账号配额。
- **/stats 页面是什么？** 可选私有管理页：设置 `STATS_TOKEN` 后查看当天全部请求公网 IP（含归属地）与账号 6 小时滑动窗口配额余量进度条；数据端点无正确口令返回 404，页面不挂导航。
- **支持 SSH（git@）地址吗？** 不支持，Worker 只处理 HTTP/HTTPS。
- **想代理其他网站？** 在 `_worker.js` 的 `ALLOWED_HOSTS` 数组中添加目标域名。

## 许可

仅供个人学习与自用，请遵守所在地区法律法规及上游服务条款。
