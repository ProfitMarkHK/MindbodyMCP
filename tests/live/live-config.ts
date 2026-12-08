export const SANDBOX_SITE_ID = '-99';

export const DEFAULT_API_URL = 'https://api.mindbodyonline.com/public/v6';

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function isTruthyFlag(value: string | undefined): boolean {
  return value !== undefined && TRUTHY.has(value.trim().toLowerCase());
}

function readNonBlankEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

export interface LiveConfig {
  siteId: string;
  apiUrl: string;
  apiKey: string;
  sourceName: string;
  sourcePassword: string;
}

export type LiveDecision =
  | { kind: 'run'; config: LiveConfig }
  | { kind: 'skip'; reason: string }
  | { kind: 'refuse'; reason: string };

const REQUIRED_CREDENTIAL_NAMES = [
  'MINDBODY_TEST_API_KEY',
  'MINDBODY_TEST_SOURCE_NAME',
  'MINDBODY_TEST_SOURCE_PASSWORD',
] as const;

function explicitOptOut(env: NodeJS.ProcessEnv): LiveDecision | undefined {
  if (!isTruthyFlag(readNonBlankEnv(env, 'SKIP_LIVE_E2E'))) return undefined;
  return {
    kind: 'skip',
    reason: 'SKIP_LIVE_E2E is set; the live tier was explicitly disabled.',
  };
}

function missingCredentials(env: NodeJS.ProcessEnv): LiveDecision | undefined {
  const missingNames = REQUIRED_CREDENTIAL_NAMES.filter((name) => !readNonBlankEnv(env, name));
  if (missingNames.length === 0) return undefined;
  return {
    kind: 'skip',
    reason:
      `No live Mindbody credentials configured (missing: ${missingNames.join(', ')}). ` +
      'Set them to run this tier against the sandbox; see tests/live/README.md. ' +
      'Ambient MINDBODY_* variables are deliberately never read.',
  };
}

function nonSandboxSiteRefusal(siteId: string): LiveDecision | undefined {
  if (siteId === SANDBOX_SITE_ID) return undefined;
  return {
    kind: 'refuse',
    reason:
      `MINDBODY_TEST_SITE_ID is "${siteId}", which is not the Mindbody sandbox (${SANDBOX_SITE_ID}). ` +
      'This tier creates and modifies records, so it will not run against a live business site. ' +
      `Unset MINDBODY_TEST_SITE_ID to use the sandbox, or set it to ${SANDBOX_SITE_ID}. ` +
      'This is a refusal, not a skip: it is a configuration error, not a missing environment.',
  };
}

export function resolveLiveTier(env: NodeJS.ProcessEnv = process.env): LiveDecision {
  const optedOut = explicitOptOut(env);
  if (optedOut) return optedOut;

  const missing = missingCredentials(env);
  if (missing) return missing;

  const siteId = readNonBlankEnv(env, 'MINDBODY_TEST_SITE_ID') ?? SANDBOX_SITE_ID;
  const refusal = nonSandboxSiteRefusal(siteId);
  if (refusal) return refusal;

  return {
    kind: 'run',
    config: {
      siteId,
      apiUrl: readNonBlankEnv(env, 'MINDBODY_TEST_API_URL') ?? DEFAULT_API_URL,
      apiKey: readNonBlankEnv(env, 'MINDBODY_TEST_API_KEY') as string,
      sourceName: readNonBlankEnv(env, 'MINDBODY_TEST_SOURCE_NAME') as string,
      sourcePassword: readNonBlankEnv(env, 'MINDBODY_TEST_SOURCE_PASSWORD') as string,
    },
  };
}

const PROXY_VARIABLES_INHERITED_FOR_REAL_EGRESS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

export function buildLiveChildEnv(
  config: LiveConfig,
  scratchDir: string,
  parentEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: parentEnv.PATH ?? '/usr/bin:/bin',
    HOME: scratchDir,
    TMPDIR: scratchDir,
    NODE_ENV: 'test',
    MINDBODY_API_URL: config.apiUrl,
    MINDBODY_API_KEY: config.apiKey,
    MINDBODY_SITE_ID: config.siteId,
    MINDBODY_SOURCE_NAME: config.sourceName,
    MINDBODY_SOURCE_PASSWORD: config.sourcePassword,
    MCP_READ_ONLY: 'false',
  };

  for (const key of PROXY_VARIABLES_INHERITED_FOR_REAL_EGRESS) {
    const value = parentEnv[key];
    if (value !== undefined && value !== '') {
      env[key] = value;
    }
  }

  return env;
}
