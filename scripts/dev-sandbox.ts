#!/usr/bin/env bun
import { SITE_RESTRICT_ENV } from '../src/utils/siteEnv.js';

export const SANDBOX_SITE_ID = '-99';
const DEFAULT_API_URL = 'https://api.mindbodyonline.com/public/v6';

export function sandboxEnv(source: Record<string, string | undefined>): Record<string, string> {
  const required = ['MINDBODY_API_KEY', 'MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'];
  const missing = required.filter((key) => !source[key]);
  if (missing.length > 0) {
    throw new Error(`Missing ${missing.join(', ')}; refusing to start without sandbox credentials`);
  }

  const requestedSiteId = source.MINDBODY_SITE_ID?.trim();
  if (requestedSiteId && requestedSiteId !== SANDBOX_SITE_ID) {
    throw new Error(
      `MINDBODY_SITE_ID is "${requestedSiteId}", not the sandbox (${SANDBOX_SITE_ID}); ` +
        'point the op:// references at the sandbox 1Password item, or unset MINDBODY_SITE_ID'
    );
  }

  return {
    MINDBODY_API_KEY: source.MINDBODY_API_KEY!,
    MINDBODY_SITE_ID: SANDBOX_SITE_ID,
    MINDBODY_SOURCE_NAME: source.MINDBODY_SOURCE_NAME!,
    MINDBODY_SOURCE_PASSWORD: source.MINDBODY_SOURCE_PASSWORD!,
    MINDBODY_API_URL: source.MINDBODY_API_URL || DEFAULT_API_URL,
    [SITE_RESTRICT_ENV]: 'true',
    MCP_READ_ONLY: source.MCP_READ_ONLY?.trim() ? source.MCP_READ_ONLY : 'false',
  };
}

if (import.meta.main) {
  Object.assign(process.env, sandboxEnv(process.env));
  const { startServer } = await import('../src/index.js');
  await startServer();
}
