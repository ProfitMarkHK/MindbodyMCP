#!/usr/bin/env bun
/**
 * Read-only beta smoke test against the Mindbody sandbox.
 *
 * This is the tester-laptop check for the gap the hermetic gates cannot close:
 * whether the four credentials resolve, whether the server process attaches the
 * staff usertoken, and whether a representative set of read-only tools answers
 * against the real v6 API. It never calls a write tool and creates no persistent
 * file: one empty temporary directory is used for the child and removed on exit.
 *
 * Order matters:
 *   1. Resolve the credentials and pin the sandbox SiteId in this process.
 *   2. Run scripts/mb-auth-check.ts first, so a broken credential layer is named
 *      before a server is spawned. It is imported dynamically, after the pin,
 *      because its singleton client reads process.env.
 *   3. Spawn scripts/dev-sandbox.ts over STDIO with a constructed environment
 *      and an empty scratch cwd, then drive the real MCP server.
 *   4. A by-ID client read only proves the client exists. The by-name read is
 *      the token proof: without a staff usertoken Mindbody returns an empty
 *      client list with HTTP 200 (AGENTS.md defect class 4). It searches by one
 *      name part, because a full "First Last" SearchText returned zero rows on
 *      the sandbox even with a valid token (observed 2026-12-01).
 *
 * Usage:
 *   op run --env-file .env.op-refs -- ./scripts/beta-smoke.sh --client-id 12345
 *
 * Exit codes: 0 all steps pass; 1 the credential probe failed (bad API key or
 * source credentials) or a tool/token step failed; 2 a usage or configuration
 * refusal (unresolved op:// reference, non-sandbox SiteId, missing client,
 * client not on this site).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sandboxEnv } from './dev-sandbox.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SANDBOX_ENTRY = resolve(HERE, 'dev-sandbox.ts');

export const USAGE = 'usage: beta-smoke --client-id <numeric sandbox client ID>';
export const RESULT_PREFIX = 'BETA_SMOKE_RESULT';
export const REQUIRED_TOOLS = [
  'getSites',
  'getLocations',
  'getStaff',
  'getClients',
  'getClasses',
  'getClientVisits',
] as const;

const SECRET_NAMES = [
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
] as const;

/** A host variable the child may inherit. Credentials are injected explicitly. */
const CHILD_ENV_ALLOW = [
  'PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

export type SandboxEnv = ReturnType<typeof sandboxEnv>;

export type ParsedArgs = { clientId: string } | { help: true } | { error: string };

/** Parses the command line: `--client-id <id>` or `--client-id=<id>` is required. */
export function parseArgs(argv: string[]): ParsedArgs {
  let clientId: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg === '--client-id' || arg.startsWith('--client-id=')) {
      if (clientId !== undefined) return { error: '--client-id was given more than once' };
      const inline = arg.includes('=');
      const value = inline ? arg.slice('--client-id='.length) : argv[i + 1];
      if (!inline) i += 1;
      if (value === undefined || !/^\d+$/.test(value)) {
        return { error: `--client-id needs a numeric Mindbody client ID, got "${value ?? ''}"` };
      }
      clientId = value;
      continue;
    }
    return { error: `unknown argument: ${arg}` };
  }
  if (clientId === undefined) return { error: `missing --client-id\n${USAGE}` };
  return { clientId };
}

/**
 * Resolve the four credentials, refusing an unresolved 1Password reference and
 * any SiteId that is not the sandbox. Names only in every diagnostic.
 */
export function resolveSandboxEnv(source: Record<string, string | undefined>): SandboxEnv {
  const unresolved = SECRET_NAMES.filter((name) => (source[name] ?? '').trim().startsWith('op://'));
  if (unresolved.length > 0) {
    throw new Error(
      `unresolved 1Password reference(s) in ${unresolved.join(', ')}; launch under ` +
        '`op run --env-file .env.op-refs -- ./scripts/beta-smoke.sh`'
    );
  }
  return sandboxEnv(source);
}

/**
 * Build the spawned server's environment from scratch. Nothing ambient is
 * copied: in particular no MINDBODY_* or MINDBODY_TEST_* value can leak in.
 */
export function buildSmokeChildEnv(
  resolved: SandboxEnv,
  parentEnv: Record<string, string | undefined>,
  scratchDir: string
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: parentEnv.PATH ?? '/usr/bin:/bin',
    HOME: scratchDir,
    TMPDIR: scratchDir,
    MINDBODY_API_KEY: resolved.MINDBODY_API_KEY,
    MINDBODY_SITE_ID: resolved.MINDBODY_SITE_ID,
    MINDBODY_SOURCE_NAME: resolved.MINDBODY_SOURCE_NAME,
    MINDBODY_SOURCE_PASSWORD: resolved.MINDBODY_SOURCE_PASSWORD,
    MINDBODY_API_URL: resolved.MINDBODY_API_URL,
  };

  for (const key of CHILD_ENV_ALLOW) {
    const value = parentEnv[key];
    if (value !== undefined && value !== '') env[key] = value;
  }

  return env;
}

/** A sandbox read is not date-sensitive; a short forward window is representative. */
export function isoDate(daysFromNow: number, now = new Date()): string {
  return new Date(now.getTime() + daysFromNow * 86_400_000).toISOString().slice(0, 10);
}

export type SmokeFailureKind = 'usage' | 'failure';

export class SmokeUsageError extends Error {}
export class SmokeFailureError extends Error {}

export interface SmokeSession {
  listTools(): Promise<string[]>;
  call(name: string, args?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export interface SmokeFailure {
  step: string;
  kind: SmokeFailureKind;
  message: string;
}

export interface SmokeCheckResult {
  steps: number;
  failures: SmokeFailure[];
}

interface SitesResult {
  site?: { id?: unknown };
  error?: string;
}

interface ClientsResult {
  clients?: Array<{ id?: unknown; firstName?: unknown; lastName?: unknown }>;
}

interface LocationsResult {
  locations?: unknown[];
}

interface StaffResult {
  staff?: unknown[];
}

interface ClassesResult {
  classes?: unknown[];
  summary?: unknown;
}

interface VisitsResult {
  visits?: unknown[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run the fixed read-only calls. A by-ID miss is a usage refusal (the tester
 * named the wrong client); a by-name miss is a token failure. Empty class and
 * visit lists are allowed, because a quiet sandbox week is not a broken tool.
 */
export async function runSmokeChecks(
  session: SmokeSession,
  clientId: string,
  out: (line: string) => void = () => {}
): Promise<SmokeCheckResult> {
  let steps = 0;
  const failures: SmokeFailure[] = [];

  const attempt = async (step: string, run: () => Promise<void>): Promise<boolean> => {
    steps += 1;
    try {
      await run();
      out(`ok    ${step}`);
      return true;
    } catch (error: unknown) {
      const kind: SmokeFailureKind = error instanceof SmokeUsageError ? 'usage' : 'failure';
      const message = messageOf(error);
      failures.push({ step, kind, message });
      out(`FAIL  ${step}: ${message}`);
      return false;
    }
  };

  if (
    !(await attempt('tools/list advertises the read-only smoke tools', async () => {
      const names = await session.listTools();
      const missing = REQUIRED_TOOLS.filter((name) => !names.includes(name));
      if (missing.length > 0) throw new SmokeFailureError(`tools/list is missing ${missing.join(', ')}`);
    }))
  ) {
    return { steps, failures };
  }

  if (
    !(await attempt('getSites identifies the -99 sandbox', async () => {
      const result = (await session.call('getSites', {})) as SitesResult;
      // availableSites only appears when no site resolved (SiteSelectionError),
      // so it cannot substitute for a real site record.
      if (result.error !== undefined || String(result.site?.id) !== '-99') {
        throw new SmokeUsageError('getSites did not resolve the -99 sandbox site');
      }
    }))
  ) {
    return { steps, failures };
  }

  let searchTerm = '';
  if (
    !(await attempt('getClients by id finds the configured client', async () => {
      const result = (await session.call('getClients', { clientIds: [clientId] })) as ClientsResult;
      const found = (result.clients ?? []).find((row) => String(row.id) === clientId);
      if (found === undefined) {
        throw new SmokeUsageError(
          `client ${clientId} is not on this site (getClients by id returned ${result.clients?.length ?? 0} row(s))`
        );
      }
      const firstName = typeof found.firstName === 'string' ? found.firstName.trim() : '';
      const lastName = typeof found.lastName === 'string' ? found.lastName.trim() : '';
      searchTerm = firstName !== '' ? firstName : lastName;
      if (searchTerm === '') throw new SmokeUsageError(`client ${clientId} has no name to search by`);
    }))
  ) {
    return { steps, failures };
  }

  if (
    !(await attempt('getClients by name returns the client (staff token attached)', async () => {
      const result = (await session.call('getClients', { searchText: searchTerm })) as ClientsResult;
      const rows = result.clients ?? [];
      if (rows.length === 0) {
        throw new SmokeFailureError(
          'getClients by name returned 0 rows; the server process did not attach the staff token'
        );
      }
      if (!rows.some((row) => String(row.id) === clientId)) {
        throw new SmokeFailureError(
          `getClients by name did not return client ${clientId}; the server process may not have the staff token attached`
        );
      }
    }))
  ) {
    return { steps, failures };
  }

  if (
    !(await attempt('getLocations returns a location list', async () => {
      const result = (await session.call('getLocations', {})) as LocationsResult;
      if (!Array.isArray(result.locations) || result.locations.length === 0) {
        throw new SmokeFailureError('getLocations returned no locations');
      }
    }))
  ) {
    return { steps, failures };
  }

  if (
    !(await attempt('getStaff returns a staff list', async () => {
      const result = (await session.call('getStaff', {})) as StaffResult;
      if (!Array.isArray(result.staff) || result.staff.length === 0) {
        throw new SmokeFailureError('getStaff returned no staff');
      }
    }))
  ) {
    return { steps, failures };
  }

  if (
    !(await attempt('getClasses returns a class list (empty allowed)', async () => {
      const result = (await session.call('getClasses', {
        startDate: isoDate(0),
        endDate: isoDate(7),
      })) as ClassesResult;
      if (!Array.isArray(result.classes) || typeof result.summary !== 'object' || result.summary === null) {
        throw new SmokeFailureError('getClasses returned an unexpected shape');
      }
    }))
  ) {
    return { steps, failures };
  }

  await attempt('getClientVisits returns a visit list (empty allowed)', async () => {
    const result = (await session.call('getClientVisits', { clientId })) as VisitsResult;
    if (!Array.isArray(result.visits)) throw new SmokeFailureError('getClientVisits returned an unexpected shape');
  });

  return { steps, failures };
}

function resultText(result: object): string {
  const content = (result as { content?: unknown }).content as Array<{ type: string; text?: string }> | undefined;
  if (!Array.isArray(content)) return '';
  return content.map((block) => block.text ?? '').join('');
}

/** Connect to the real sandbox launcher over STDIO with a constructed env. */
export async function connectSmokeSession(
  childEnv: Record<string, string>,
  scratchDir: string
): Promise<SmokeSession> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['run', SANDBOX_ENTRY],
    cwd: scratchDir,
    env: childEnv,
    stderr: 'pipe',
  });
  let stderrText = '';
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    stderrText = (stderrText + chunk.toString()).slice(-2048);
  });

  const client = new Client({ name: 'mindbody-beta-smoke', version: '0.0.0' });
  try {
    await client.connect(transport);
  } catch (error: unknown) {
    await client.close().catch(() => undefined);
    const tail = stderrText.trim();
    const reason = tail === '' ? messageOf(error) : `${messageOf(error)}: ${tail}`;
    throw new SmokeFailureError(`server failed to start: ${reason.slice(-1200)}`);
  }

  return {
    async listTools() {
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name);
    },
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const text = resultText(result);
      if (result.isError) {
        throw new SmokeFailureError(`${name} failed: ${text.slice(0, 400)}`);
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new SmokeFailureError(`${name} returned non-JSON output`);
      }
    },
    async close() {
      const pid = transport.pid;
      if (pid) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // Already gone.
        }
      }
      await client.close();
    },
  };
}

/** Usage refusals win over ordinary failures, matching the documented exit contract. */
export function exitCodeFor(failures: SmokeFailure[]): number {
  if (failures.some((failure) => failure.kind === 'usage')) return 2;
  return failures.length > 0 ? 1 : 0;
}

/** The one machine-readable line a tester or CI job can grep for. */
export function resultLine(steps: number, failures: SmokeFailure[], site: string, clientId: string): string {
  return `${RESULT_PREFIX} steps=${steps} failures=${failures.length} site=${site} client=${clientId}`;
}

export function finish(
  steps: number,
  failures: SmokeFailure[],
  site: string,
  clientId: string,
  out: (line: string) => void = (line) => console.log(line)
): number {
  out(resultLine(steps, failures, site, clientId));
  return exitCodeFor(failures);
}

/** Run the smoke and return its exit code. Kept separate so tests never spawn it. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseArgs(argv);
  if ('help' in parsed) {
    console.log(USAGE);
    return 0;
  }
  if ('error' in parsed) {
    console.error(parsed.error);
    return finish(0, [{ step: 'arguments', kind: 'usage', message: parsed.error }], 'unresolved', 'unset');
  }

  let resolved: SandboxEnv;
  try {
    resolved = resolveSandboxEnv(process.env);
  } catch (error: unknown) {
    const message = messageOf(error);
    console.error(`beta-smoke: ${message}`);
    return finish(0, [{ step: 'credentials', kind: 'usage', message }], 'unresolved', parsed.clientId);
  }

  // The probe's singleton client reads process.env at request time, and its
  // module is imported below, after this pin.
  Object.assign(process.env, resolved);

  let steps = 0;
  let failures: SmokeFailure[] = [];
  try {
    const { runProbe } = await import('./mb-auth-check.js');
    steps += 1;
    const probeExit = await runProbe({ env: resolved, clientId: parsed.clientId });
    if (probeExit !== 0) {
      failures.push({
        step: 'credential and token probe',
        kind: probeExit === 2 ? 'usage' : 'failure',
        message: `runProbe exited ${probeExit}`,
      });
      return finish(steps, failures, '-99', parsed.clientId);
    }

    const scratchDir = mkdtempSync(join(tmpdir(), 'mindbody-mcp-beta-smoke-'));
    try {
      const childEnv = buildSmokeChildEnv(resolved, process.env, scratchDir);
      const session = await connectSmokeSession(childEnv, scratchDir);
      try {
        const result = await runSmokeChecks(session, parsed.clientId, (line) => console.log(line));
        steps += result.steps;
        failures = result.failures;
      } finally {
        await session.close().catch(() => undefined);
      }
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  } catch (error: unknown) {
    const message = messageOf(error);
    console.error(`FAIL  smoke: ${message}`);
    failures.push({
      step: 'smoke',
      kind: error instanceof SmokeUsageError ? 'usage' : 'failure',
      message,
    });
  }

  return finish(steps, failures, '-99', parsed.clientId);
}

if (import.meta.main) {
  process.exit(await main());
}
