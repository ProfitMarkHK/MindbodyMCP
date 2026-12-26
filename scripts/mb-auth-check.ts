#!/usr/bin/env bun
import axios, { type AxiosInstance } from 'axios';
import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../src/api/client.js';

const REQUIRED = ['MINDBODY_API_KEY', 'MINDBODY_SITE_ID', 'MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'] as const;

export const EXIT_ALL_PASSED = 0;
export const EXIT_CREDENTIAL_FAILED = 1;
export const EXIT_USAGE = 2;

export const USAGE = 'usage: mb-auth-check [--client-id <numeric client ID>]';

export const HELP = [
  USAGE,
  '',
  'Names the broken Mindbody credential. Read-only. A full run makes one activation-code read,',
  'two token issues (one direct, one by the server client for the search), one client record',
  'read and one client search. Run it under 1Password:',
  '  op run --env-file .env.op-refs -- ./scripts/mb-auth-check.sh --client-id 12345',
  '  op run --env-file .env.op-refs -- pwsh -NoProfile -File ./scripts/mb-auth-check.ps1 --client-id 12345',
  '',
  'Exit codes:',
  `  ${EXIT_ALL_PASSED}  every step passed`,
  `  ${EXIT_CREDENTIAL_FAILED}  a credential or the token read failed, or Mindbody gave no usable answer`,
  `  ${EXIT_USAGE}  no --client-id, that client is not on this site, or it has no name to search by`,
].join('\n');

export interface ProbeOptions {
  env: Record<string, string | undefined>;
  clientId?: string;
  http?: AxiosInstance;
  client?: IMindbodyClient;
  out?: (line: string) => void;
}

export type ParsedArgs = { clientId?: string } | { error: string };

const NO_USABLE_REPLY_STATUS = 0;
const CREDENTIAL_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403]);

interface MindbodyAnswerOrTransportFailure {
  status: number;
  data: unknown;
}

interface Report {
  line: (text: string) => void;
  pass: (text: string) => void;
  fail: (text: string, hint?: string) => void;
}

type SiteStepOutcome = 'valid' | 'refused' | 'inconclusive';
type TokenStepOutcome = 'issued' | 'refused' | 'inconclusive';
type ClientStepOutcome = 'passed' | 'failed' | 'inconclusive' | 'unclassified-error' | 'not-on-site' | 'no-name' | 'not-run';

function mindbodyErrorCodeAndMessage(data: unknown): string {
  const error = (data as { Error?: { Code?: unknown; Message?: unknown } } | null | undefined)?.Error;
  if (!error) return '';
  const code = error.Code === undefined ? '' : String(error.Code);
  const message = typeof error.Message === 'string' ? error.Message : '';
  return [code, message].filter(Boolean).join(': ');
}

function describe(answer: MindbodyAnswerOrTransportFailure): string {
  if (answer.status === NO_USABLE_REPLY_STATUS) return String(answer.data);
  return [String(answer.status), mindbodyErrorCodeAndMessage(answer.data)].filter(Boolean).join(' ');
}

function tokenRefusalHint(issuedStatus: number, siteStatus: number): string | undefined {
  if (!CREDENTIAL_REFUSAL_STATUSES.has(issuedStatus)) {
    return 'Mindbody neither accepted nor refused the source credentials, so do not change them. Re-run this probe.';
  }
  if (siteStatus !== 200) return undefined;
  if (issuedStatus === 403) {
    return 'the API key and site are valid, so the source user most likely needs a web sign-in: ' +
      'run `bun run mb:web-login` (scripts/mb-web-login.ts) at a screen, then re-run this probe. ' +
      'If a DeniedAccess survives it, rotate the source credentials or report it to Mindbody.';
  }
  return 'the API key is fine, so this is MINDBODY_SOURCE_NAME or MINDBODY_SOURCE_PASSWORD. ' +
    'Fix the 1Password item, then restart the sidecar: the values are read at launch.';
}

const isSuccess = (status: number): boolean => status >= 200 && status < 300;

function unreadableReply(status: number, reason: string): MindbodyAnswerOrTransportFailure {
  return { status: NO_USABLE_REPLY_STATUS, data: `HTTP ${status} reply could not be read: ${reason}` };
}

function requireJsonObject(answer: MindbodyAnswerOrTransportFailure): MindbodyAnswerOrTransportFailure {
  const isObject = typeof answer.data === 'object' && answer.data !== null;
  return isSuccess(answer.status) && !isObject ? unreadableReply(answer.status, 'the body is not a JSON object') : answer;
}

async function send(
  run: () => Promise<{ status: number; data: unknown }>
): Promise<MindbodyAnswerOrTransportFailure> {
  try {
    const response = await run();
    return { status: response.status, data: response.data };
  } catch (error: unknown) {
    if (axios.isAxiosError(error) && error.response) {
      if (isSuccess(error.response.status)) return unreadableReply(error.response.status, error.message);
      return { status: error.response.status, data: error.response.data };
    }
    return { status: NO_USABLE_REPLY_STATUS, data: `no response ${error instanceof Error ? error.message : String(error)}` };
  }
}

function checkVariableNamesPresent(env: ProbeOptions['env'], report: Report): boolean {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    report.fail(
      `missing environment variables: ${missing.join(' ')}`,
      'for the sandbox run: bun run mb:auth-check --client-id <numeric client ID>'
    );
    return false;
  }
  report.pass(`all four variables are set (${REQUIRED.join(', ')})`);
  return true;
}

function rawHttpThatReportsEveryStatus(env: ProbeOptions['env']): AxiosInstance {
  return axios.create({
    baseURL: (env.MINDBODY_API_URL || 'https://api.mindbodyonline.com/public/v6').replace(/\/+$/, ''),
    timeout: 30_000,
    validateStatus: () => true,
  });
}

async function checkApiKeyAndSiteId(
  http: AxiosInstance,
  keyHeaders: Record<string, string>,
  report: Report
): Promise<MindbodyAnswerOrTransportFailure> {
  const site = requireJsonObject(await send(() => http.get('/site/activationcode', { headers: keyHeaders })));
  if (site.status === 200) {
    report.pass('GET /site/activationcode -> 200 (API key and SiteId are valid)');
  } else {
    report.fail(
      `GET /site/activationcode -> ${describe(site)}`,
      CREDENTIAL_REFUSAL_STATUSES.has(site.status)
        ? 'check MINDBODY_API_KEY and MINDBODY_SITE_ID and, on the sandbox, the key IP allow-list.'
        : 'Mindbody neither accepted nor refused the API key and site, so do not change them. Re-run this probe.'
    );
  }
  return site;
}

async function checkSourceCredentialsIssueToken(
  http: AxiosInstance,
  env: ProbeOptions['env'],
  keyHeaders: Record<string, string>,
  siteStatus: number,
  report: Report
): Promise<TokenStepOutcome> {
  const issued = requireJsonObject(
    await send(() =>
      http.post(
        '/usertoken/issue',
        { Username: env.MINDBODY_SOURCE_NAME, Password: env.MINDBODY_SOURCE_PASSWORD },
        { headers: { ...keyHeaders, 'Content-Type': 'application/json' } }
      )
    )
  );
  const token = issued.status === 200 ? (issued.data as { AccessToken?: unknown } | null)?.AccessToken : undefined;
  if (typeof token === 'string' && token.length > 0) {
    report.pass('POST /usertoken/issue -> 200 (source credentials authenticate)');
    return 'issued';
  }
  const reason = issued.status === 200 ? '200 with no AccessToken in the answer' : describe(issued);
  report.fail(`POST /usertoken/issue -> ${reason}`, tokenRefusalHint(issued.status, siteStatus));
  return CREDENTIAL_REFUSAL_STATUSES.has(issued.status) ? 'refused' : 'inconclusive';
}

type ClientRecordRead =
  | { outcome: 'not-on-site' | 'failed' | 'inconclusive' }
  | { outcome: 'found'; firstName?: unknown; lastName?: unknown };

async function readClientRecordWithApiKeyOnly(
  http: AxiosInstance,
  clientId: string,
  keyHeaders: Record<string, string>,
  report: Report
): Promise<ClientRecordRead> {
  const record = requireJsonObject(
    await send(() => http.get('/client/clientcompleteinfo', { params: { ClientId: clientId }, headers: keyHeaders }))
  );
  const client = (record.data as { Client?: { Id?: unknown; FirstName?: unknown; LastName?: unknown } } | null)
    ?.Client;
  const isThisClient = record.status === 200 && client !== undefined && String(client.Id) === clientId;

  if (!isThisClient && (record.status === 400 || record.status === 200)) {
    report.line(`skip  client ${clientId} is not on this site: ${describe(record)}`);
    return { outcome: 'not-on-site' };
  }
  if (!isThisClient) {
    report.fail(`GET /client/clientcompleteinfo -> ${describe(record)}`);
    return { outcome: CREDENTIAL_REFUSAL_STATUSES.has(record.status) ? 'failed' : 'inconclusive' };
  }
  report.pass(`GET /client/clientcompleteinfo -> client ${clientId} exists on this site`);
  return { outcome: 'found', firstName: client?.FirstName, lastName: client?.LastName };
}

function singleNamePartToSearchBy(firstName: unknown, lastName: unknown): string | undefined {
  return [firstName, lastName]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .find((part) => part !== '');
}

const SERVER_CLIENT_REFUSAL = /^Mindbody (?:Auth Error|user token request failed) \((?:400|401|403)\)/;
const SERVER_CLIENT_ERROR_WITHOUT_ITS_STATUS = /^Mindbody API Error: .*\(Code: .*\)$/s;

function searchFailureOutcome(message: string): ClientStepOutcome {
  if (SERVER_CLIENT_REFUSAL.test(message)) return 'failed';
  return SERVER_CLIENT_ERROR_WITHOUT_ITS_STATUS.test(message) ? 'unclassified-error' : 'inconclusive';
}

function siteOutcome(status: number): SiteStepOutcome {
  if (status === 200) return 'valid';
  return CREDENTIAL_REFUSAL_STATUSES.has(status) ? 'refused' : 'inconclusive';
}

async function searchClientsThroughServerClient(
  client: IMindbodyClient,
  clientId: string,
  searchTerm: string,
  report: Report
): Promise<ClientStepOutcome> {
  try {
    const { items } = await fetchAllPages<{ Id?: unknown }>(client, '/client/clients', { SearchText: searchTerm }, 'Clients');
    if (items.some((row) => String(row?.Id) === clientId)) {
      report.pass(`GET /client/clients (searched for client ${clientId}) -> found: the token unlocks client data`);
      return 'passed';
    }
    report.fail(
      `GET /client/clients (searched for client ${clientId}) -> ${items.length} row(s), client ${clientId} not among them: token accepted, client data not visible`,
      'check that the source user is staff on this site in the SiteId header. A token issued without staff access answers this way.'
    );
    return 'failed';
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    report.fail(`GET /client/clients (searched for client ${clientId}) -> ${message}`);
    return searchFailureOutcome(message);
  }
}

async function checkClientSteps(
  options: ProbeOptions,
  http: AxiosInstance,
  keyHeaders: Record<string, string>,
  tokenIssued: boolean,
  report: Report
): Promise<ClientStepOutcome> {
  if (!options.clientId) {
    report.line('skip  client steps: not run, pass --client-id <id> (a client on this site)');
    return 'not-run';
  }
  if (!tokenIssued) {
    report.line('skip  client steps: not run, no token from step 3');
    return 'not-run';
  }
  const clientId = options.clientId;
  const record = await readClientRecordWithApiKeyOnly(http, clientId, keyHeaders, report);
  if (record.outcome !== 'found') return record.outcome;

  const searchTerm = singleNamePartToSearchBy(record.firstName, record.lastName);
  if (searchTerm === undefined) {
    report.line(`skip  client ${clientId} has no name to search by: the token read was not run`);
    return 'no-name';
  }
  return searchClientsThroughServerClient(options.client ?? mindbodyClient, clientId, searchTerm, report);
}

function verdict(
  siteOutcome: SiteStepOutcome,
  tokenOutcome: TokenStepOutcome,
  clientOutcome: ClientStepOutcome,
  clientId: string | undefined,
  report: Report
): number {
  report.line('');
  if (siteOutcome === 'refused' || tokenOutcome === 'refused' || clientOutcome === 'failed') {
    report.line('Verdict: auth is broken. Correcting 1Password alone changes nothing for a running sidecar: restart it.');
    return EXIT_CREDENTIAL_FAILED;
  }
  if (siteOutcome === 'inconclusive' || tokenOutcome === 'inconclusive' || clientOutcome === 'inconclusive') {
    report.line('Verdict: inconclusive. Mindbody gave no usable answer to a step above, which says nothing about the credentials. Re-run before changing 1Password.');
    return EXIT_CREDENTIAL_FAILED;
  }
  if (clientOutcome === 'unclassified-error') {
    report.line('Verdict: inconclusive. The client search failed with the Mindbody error above, after credentials 1 to 3 worked. Read its code before changing 1Password.');
    return EXIT_CREDENTIAL_FAILED;
  }
  if (clientOutcome === 'not-on-site') {
    report.line(`Verdict: credentials 1 to 3 work; --client-id ${clientId} is not a client on this site. Re-run with one that is.`);
    return EXIT_USAGE;
  }
  if (clientOutcome === 'no-name') {
    report.line(`Verdict: credentials 1 to 3 work; client ${clientId} has no name to search by, so the token read was not run. Re-run with a client that has one.`);
    return EXIT_USAGE;
  }
  if (clientOutcome === 'not-run') {
    report.line('Verdict: credentials 1 to 3 work; the client steps were not run. Re-run with --client-id <id>.');
    return EXIT_USAGE;
  }
  report.line('Verdict: all four credentials work. If a running server still fails, it is holding older values: restart it.');
  return EXIT_ALL_PASSED;
}

export async function runProbe(options: ProbeOptions): Promise<number> {
  const { env } = options;
  const out = options.out ?? ((line: string) => console.log(line));
  const report: Report = {
    line: out,
    pass: (text) => out(`ok    ${text}`),
    fail: (text, hint) => {
      out(`FAIL  ${text}`);
      if (hint) out(`      ${hint}`);
    },
  };

  if (!checkVariableNamesPresent(env, report)) return EXIT_CREDENTIAL_FAILED;

  const http = options.http ?? rawHttpThatReportsEveryStatus(env);
  const keyHeaders = { 'Api-Key': env.MINDBODY_API_KEY!, SiteId: env.MINDBODY_SITE_ID!, Accept: 'application/json' };

  const site = await checkApiKeyAndSiteId(http, keyHeaders, report);
  const tokenOutcome = await checkSourceCredentialsIssueToken(http, env, keyHeaders, site.status, report);
  const clientOutcome = await checkClientSteps(options, http, keyHeaders, tokenOutcome === 'issued', report);

  return verdict(siteOutcome(site.status), tokenOutcome, clientOutcome, options.clientId, report);
}

export function parseArgs(argv: string[]): ParsedArgs {
  let clientId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--client-id' || arg.startsWith('--client-id=')) {
      const value = arg.includes('=') ? arg.slice('--client-id='.length) : argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        return { error: `--client-id needs a numeric Mindbody client ID, got "${value ?? ''}"` };
      }
      clientId = value;
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  return { clientId };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(HELP);
    process.exit(EXIT_ALL_PASSED);
  }
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    console.error(USAGE);
    process.exit(EXIT_USAGE);
  }
  process.exit(await runProbe({ env: process.env, clientId: parsed.clientId }));
}
