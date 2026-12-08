export const READ_ONLY_ENV = 'MCP_READ_ONLY';
export const SANDBOX_SITE_ID = '-99';
export const READ_ONLY_FLAGS: ReadonlySet<string> = new Set(['--read-only', '--no-writes']);
export const ALLOW_WRITES_FLAG = '--allow-writes';
export const CONFIRM_PROD_WRITES_FLAG = '--confirm-prod-writes';

export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'addClientToClass',
  'removeClientFromClass',
  'substituteClassTeacher',
  'addClient',
  'updateClient',
  'addClientArrival',
  'checkoutShoppingCart',
  'purchaseContract',
  'addAppointment',
  'updateAppointment',
  'cancelAppointments',
  'cancelClientBooking',
  'addClientToEnrollment',
  'cancelEnrollmentVisits',
  'setStylistTier',
  'setSessionTypeService',
]);

export const AUTH_WRITE_PATHS: ReadonlySet<string> = new Set(['/usertoken/issue', '/usertoken/renew']);

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export type ReadOnlySource = 'cli' | 'environment' | 'site-default';

export interface ReadOnlyDecision {
  readOnly: boolean;
  source: ReadOnlySource;
  siteId: string;
  flag?: string;
  envValue?: string;
}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
}

export class ReadOnlyModeError extends Error {
  readonly isReadOnlyError = true;

  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyModeError';
  }
}

export function parseReadOnlyValue(raw: string | undefined): boolean | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if (lower === 'true' || lower === '1') return true;
  if (lower === 'false' || lower === '0') return false;
  throw new Error(`${READ_ONLY_ENV} must be true, 1, false or 0 (case-insensitive); got "${raw}"`);
}

export function defaultReadOnlyForSite(siteId: string): boolean {
  return siteId.trim() !== SANDBOX_SITE_ID;
}

export function readOnlyFlag(argv: readonly string[]): string | undefined {
  const readOnly = argv.find((arg) => READ_ONLY_FLAGS.has(arg));
  const allowWrites = argv.find((arg) => arg === ALLOW_WRITES_FLAG);
  if (readOnly !== undefined && allowWrites !== undefined) {
    throw new Error(`${readOnly} and ${allowWrites} cannot be used together`);
  }
  return readOnly ?? allowWrites;
}

export function resolveReadOnlyMode(input: {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  siteId: string;
}): ReadOnlyDecision {
  const siteId = input.siteId.trim();
  const envValue = input.env[READ_ONLY_ENV];
  const flag = readOnlyFlag(input.argv);
  if (flag !== undefined) {
    return { readOnly: flag !== ALLOW_WRITES_FLAG, source: 'cli', siteId, flag, envValue };
  }
  const envReadOnly = parseReadOnlyValue(envValue);
  if (envReadOnly !== undefined) {
    return { readOnly: envReadOnly, source: 'environment', siteId, envValue };
  }
  return { readOnly: defaultReadOnlyForSite(siteId), source: 'site-default', siteId, envValue };
}

export function describeReadOnlyMode(decision: ReadOnlyDecision): string {
  const mode = decision.readOnly ? 'ON (writes blocked)' : 'OFF (writes allowed)';
  if (decision.source === 'cli') {
    const incoming = decision.envValue === undefined ? 'unset' : `${READ_ONLY_ENV}=${decision.envValue}`;
    return `${READ_ONLY_ENV}: read-only ${mode} via ${decision.flag} (incoming ${incoming}; site ${decision.siteId})`;
  }
  if (decision.source === 'environment') {
    return `${READ_ONLY_ENV}: read-only ${mode} from ${READ_ONLY_ENV}=${decision.envValue} (site ${decision.siteId})`;
  }
  return `${READ_ONLY_ENV}: read-only ${mode} by default for ${decision.siteId === SANDBOX_SITE_ID ? 'the sandbox' : 'production'} site ${decision.siteId}; ${
    decision.siteId === SANDBOX_SITE_ID
      ? 'pass --read-only to block writes'
      : `writes need ${ALLOW_WRITES_FLAG} (through launch:prod: ${ALLOW_WRITES_FLAG} ${CONFIRM_PROD_WRITES_FLAG})`
  }`;
}

export function toolAnnotations(name: string): ToolAnnotations {
  return WRITE_TOOL_NAMES.has(name)
    ? { readOnlyHint: false, destructiveHint: true }
    : { readOnlyHint: true, destructiveHint: false };
}

export function decorateTools<T extends { name: string }>(
  tools: readonly T[],
  readOnly: boolean
): Array<T & { annotations: ToolAnnotations }> {
  return tools
    .filter((tool) => !(readOnly && WRITE_TOOL_NAMES.has(tool.name)))
    .map((tool) => Object.assign({}, tool, { annotations: toolAnnotations(tool.name) }));
}

let configuredDecision: ReadOnlyDecision | null = null;

export function configureReadOnlyMode(decision: ReadOnlyDecision): void {
  configuredDecision = decision;
}

export function resetReadOnlyMode(): void {
  configuredDecision = null;
}

export function currentReadOnlyDecision(): ReadOnlyDecision {
  configuredDecision ??= resolveReadOnlyMode({
    argv: process.argv.slice(2),
    env: process.env,
    siteId: process.env.MINDBODY_SITE_ID ?? '',
  });
  return configuredDecision;
}

export function isReadOnlyMode(): boolean {
  return currentReadOnlyDecision().readOnly;
}

export function isWriteTool(name: string): boolean {
  return WRITE_TOOL_NAMES.has(name);
}

export function assertToolAllowed(name: string): void {
  if (!isWriteTool(name) || !isReadOnlyMode()) return;
  throw new ReadOnlyModeError(
    `${READ_ONLY_ENV} is active: tool "${name}" changes Mindbody or local pricing-map state and is blocked`
  );
}

export function normalizedRequestPath(url: string | undefined): string {
  return (url ?? '').split('?')[0].replace(/\/+$/, '').toLowerCase();
}

export function isAllowedInReadOnly(method: string | undefined, url: string | undefined): boolean {
  const verb = (method ?? 'GET').toUpperCase();
  if (READ_METHODS.has(verb)) return true;
  if (verb !== 'POST') return false;
  const path = normalizedRequestPath(url);
  return [...AUTH_WRITE_PATHS].some((allowed) => path.endsWith(allowed));
}

export function assertMethodAllowed(
  method: string | undefined,
  url: string | undefined,
  readOnly: boolean = isReadOnlyMode()
): void {
  if (!readOnly || isAllowedInReadOnly(method, url)) return;
  const verb = (method ?? 'GET').toUpperCase();
  throw new ReadOnlyModeError(
    `${READ_ONLY_ENV} is active: refusing ${verb} ${url ?? ''}. Read-only mode allows only GET, HEAD and OPTIONS to Mindbody, plus POST /usertoken/issue and /usertoken/renew`
  );
}
