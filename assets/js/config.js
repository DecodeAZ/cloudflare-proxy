/**
 * Cloudflare Proxy — Site Configuration (LOCAL PREVIEW ONLY)
 * ========================================
 * When deployed, the Worker serves this file DYNAMICALLY from the `DOMAIN`
 * environment variable (Workers dashboard → Settings → Variables and Secrets);
 * unset/blank defaults to 'example.com'. This repo copy is only used for local
 * static preview — leave DOMAIN empty. Never commit real domains.
 */
window.CF_PROXY = {
  DOMAIN: '',
};
