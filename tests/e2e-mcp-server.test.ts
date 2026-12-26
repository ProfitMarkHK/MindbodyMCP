import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import {
  CANCELLATION_FIXTURES,
  CONTACT_LOG_FIXTURES,
  ENROLLMENT_FIXTURES,
  LATE_CANCEL_FIXTURES,
  MindbodyStub,
  STUB_CLASSES,
  STUB_FIXTURES,
  STUB_PAGE_CAPS,
  buildStubEnv,
} from './support/mindbody-stub.js';
import { addDays } from '../src/utils/dates.js';
import { siteDateString } from '../src/utils/siteTime.js';
import { WRITE_TOOL_NAMES } from '../src/readOnly.js';
import { CONTACT_LOG_END_DATE, CONTACT_LOG_START_DATE } from '../src/tools/clientContactLogs.js';

setDefaultTimeout(30_000);

const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
const AUTH_HARNESS_ENTRY = resolve(__dirname, './support/auth-harness.ts');
const BUN_BINARY = process.execPath;

const OAUTH_ISSUE_PATH = '/public/v6/usertoken/issue';
const CLIENTS_PATH = '/public/v6/client/clients';
const CLIENT_VISITS_PATH = '/public/v6/client/clientvisits';
const STAFF_APPOINTMENTS_PATH = '/public/v6/appointment/staffappointments';
const UPDATE_APPOINTMENT_PATH = '/public/v6/appointment/updateappointment';
const SITE_SITES_PATH = '/public/v6/site/sites';
const CLASSES_PATH = '/public/v6/class/classes';
const STAFF_PATH = '/public/v6/staff/staff';
const CLIENT_SCHEDULE_PATH = '/public/v6/client/clientschedule';
const CONTACT_LOGS_PATH = '/public/v6/client/contactlogs';
const ADD_CONTACT_LOG_PATH = '/public/v6/client/addcontactlog';
const DELETE_CONTACT_LOG_PATH = '/public/v6/client/deletecontactlog';

function cancellationFixture(id: number): Record<string, unknown> {
  const found = CANCELLATION_FIXTURES.appointments.find((appointment) => appointment.Id === id);
  if (!found) throw new Error(`No cancellation fixture with id ${id}`);
  return found;
}

const EXPECTED_TOOL_NAMES = [
  'getTeacherSchedule',
  'getStaff',
  'getSignedInStaff',
  'getClasses',
  'getClassDescriptions',
  'getClassSchedules',
  'addClientToClass',
  'removeClientFromClass',
  'getWaitlistEntries',
  'substituteClassTeacher',
  'getClassVisits',
  'getClients',
  'addClient',
  'updateClient',
  'getClientVisits',
  'getClientSchedule',
  'getClientMemberships',
  'addClientArrival',
  'getClientAccountBalances',
  'getClientContracts',
  'getClientFormulaNotes',
  'getClientCompleteInfo',
  'getClientPurchases',
  'getClientContactLogs',
  'addContactLog',
  'deleteContactLog',
  'getServices',
  'resolveCheckoutService',
  'getPricingMap',
  'setStylistTier',
  'getSessionTypePricingOptions',
  'setSessionTypeService',
  'getPackages',
  'getProducts',
  'getContracts',
  'getCustomPaymentMethods',
  'getSales',
  'getSale',
  'checkoutShoppingCart',
  'purchaseContract',
  'getSites',
  'getLocations',
  'getPrograms',
  'getResources',
  'getSessionTypes',
  'getActivationCode',
  'getStaffAppointments',
  'addAppointment',
  'updateAppointment',
  'cancelAppointments',
  'cancelClientBooking',
  'getBookableItems',
  'getActiveSessionTimes',
  'getScheduleItems',
  'getEnrollments',
  'addClientToEnrollment',
  'getClientEnrollments',
  'cancelEnrollmentVisits',
] as const;

interface ToolDescriptor {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

interface ScopedServer {
  client: Client;
  transport: StdioClientTransport;
  stderrText: () => string;
  stop: () => Promise<void>;
}

let stub: MindbodyStub;
let scratchDir: string;
let childEnv: Record<string, string>;
let transport: StdioClientTransport;
let client: Client;
let serverStderr: string[] = [];
let e2eTestCount = 0;
let e2ePassCount = 0;
let runningTestName: string | undefined;

afterEach(() => {
  runningTestName = undefined;
});

function itE2E(name: string, fn: () => unknown, timeout?: number) {
  e2eTestCount += 1;
  return it(
    name,
    async () => {
      runningTestName = name;
      await fn();
      const finishedBeforeItsTimeout = runningTestName === name;
      if (finishedBeforeItsTimeout) e2ePassCount += 1;
    },
    timeout
  );
}

const GATE2_SENTINEL_READ_BY_CHECK_GATES_SH = 'GATE2_E2E_RESULT';

function resultJson(result: { content?: unknown }): any {
  const content = result.content as Array<{ type: string; text?: string }>;
  expect(Array.isArray(content)).toBe(true);
  expect(content[0]?.type).toBe('text');
  return JSON.parse(content[0]?.text ?? '');
}

function resultText(result: { content?: unknown }): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((block) => block.text ?? '').join('');
}

const SDK_STDIO_CLOSE_WAITS_FOR_EXIT_MS = 2_000;

function signalUnlessAlreadyGone(pid: number): boolean {
  try {
    return process.kill(pid, 'SIGTERM');
  } catch {
    return false;
  }
}

async function shutdownConnection(closingClient: Pick<Client, 'close'>, closingTransport: StdioClientTransport) {
  const pid = closingTransport.pid;
  if (pid) {
    signalUnlessAlreadyGone(pid);
  }
  await closingClient.close();
}

async function startScopedServer(
  env: Record<string, string>,
  cwd: string
): Promise<ScopedServer> {
  const scopedTransport = new StdioClientTransport({
    command: BUN_BINARY,
    args: ['run', SERVER_ENTRY],
    cwd,
    env,
    stderr: 'pipe',
  });

  const chunks: string[] = [];
  scopedTransport.stderr?.on('data', (chunk: Buffer | string) => chunks.push(chunk.toString()));

  const scopedClient = new Client({ name: 'e2e-scoped-client', version: '0.0.0' });
  await scopedClient.connect(scopedTransport);

  return {
    client: scopedClient,
    transport: scopedTransport,
    stderrText: () => chunks.join(''),
    stop: () => shutdownConnection(scopedClient, scopedTransport),
  };
}

function apiRequestsOf(target: MindbodyStub) {
  return target.requests.filter((request) => request.path !== OAUTH_ISSUE_PATH);
}

beforeAll(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), 'mindbody-mcp-e2e-'));

  stub = await MindbodyStub.start();
  childEnv = buildStubEnv({ apiUrl: stub.apiUrl, scratchDir });

  transport = new StdioClientTransport({
    command: BUN_BINARY,
    args: ['run', SERVER_ENTRY],
    cwd: scratchDir,
    env: childEnv,
    stderr: 'pipe',
  });

  const stderrStream = transport.stderr;
  if (stderrStream) {
    stderrStream.on('data', (chunk: Buffer | string) => {
      serverStderr.push(chunk.toString());
    });
  }

  client = new Client({ name: 'e2e-test-client', version: '0.0.0' });
  await client.connect(transport);
});

afterAll(async () => {
  await shutdownConnection(client, transport).catch(() => undefined);
  try {
    await stub?.close();
  } finally {
    if (scratchDir) {
      rmSync(scratchDir, { recursive: true, force: true });
    }
    console.log(`${GATE2_SENTINEL_READ_BY_CHECK_GATES_SH} tests=${e2eTestCount} failures=${e2eTestCount - e2ePassCount}`);
  }
});

describe('hermeticity', () => {
  itE2E('spawns the server with a clean-room env: only PATH is inherited, and every Mindbody value is a stub fake', () => {
    expect(Object.keys(childEnv).sort()).toEqual([
      'HOME',
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'MCP_READ_ONLY',
      'MINDBODY_API_KEY',
      'MINDBODY_API_URL',
      'MINDBODY_SITE_ID',
      'MINDBODY_SOURCE_NAME',
      'MINDBODY_SOURCE_PASSWORD',
      'NODE_ENV',
      'NO_PROXY',
      'PATH',
      'TMPDIR',
    ]);

    expect(childEnv.MINDBODY_API_KEY).toBe(STUB_FIXTURES.apiKey);
    expect(childEnv.MINDBODY_SITE_ID).toBe(STUB_FIXTURES.siteId);
    expect(childEnv.MINDBODY_SOURCE_NAME).toBe(STUB_FIXTURES.sourceName);
    expect(childEnv.MINDBODY_SOURCE_PASSWORD).toBe(STUB_FIXTURES.sourcePassword);
    expect(childEnv.MCP_READ_ONLY).toBe('false');

    for (const key of Object.keys(process.env).filter((k) => k.startsWith('MINDBODY_'))) {
      const childValue = childEnv[key];
      if (childValue === undefined) continue;
      expect([
        STUB_FIXTURES.apiKey,
        STUB_FIXTURES.siteId,
        STUB_FIXTURES.sourceName,
        STUB_FIXTURES.sourcePassword,
        stub.apiUrl,
      ]).toContain(childValue);
    }
  });

  itE2E('runs the server from a cwd with no .env file in it', () => {
    expect(existsSync(join(scratchDir, '.env'))).toBe(false);
    expect(readdirSync(scratchDir).filter((entry) => entry.startsWith('.env'))).toEqual([]);
  });

  itE2E('points the server at the loopback stub', () => {
    expect(childEnv.MINDBODY_API_URL).toBe(stub.apiUrl);
    expect(stub.origin.startsWith('http://127.0.0.1:')).toBe(true);
  });
});

describe('handshake', () => {
  itE2E('B116: reports its name and the published package version after initialize', () => {
    const { version } = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { version: string };
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(client.getServerVersion()).toEqual({ name: 'mindbody-mcp', version });
  });

  itE2E('negotiates an explicitly requested protocol version', async () => {
    const requested = '2024-11-05';
    expect(requested).not.toBe(LATEST_PROTOCOL_VERSION);
    const otherTransport = new StdioClientTransport({
      command: BUN_BINARY,
      args: ['run', SERVER_ENTRY],
      cwd: scratchDir,
      env: childEnv,
      stderr: 'pipe',
    });
    const firstReply = new Promise((resolveReply) => {
      otherTransport.onmessage = resolveReply;
    });
    try {
      await otherTransport.start();
      await otherTransport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: requested, capabilities: {}, clientInfo: { name: 'e2e-version-probe', version: '0.0.0' } },
      });
      expect(await firstReply).toMatchObject({
        id: 1,
        result: { protocolVersion: requested, serverInfo: { name: 'mindbody-mcp' }, capabilities: { tools: {} } },
      });
    } finally {
      await shutdownConnection(otherTransport, otherTransport);
    }
  });

  itE2E('announces tool capability and writes diagnostics to stderr, not stdout', () => {
    expect(client.getServerCapabilities()).toHaveProperty('tools');
    expect(client.getServerCapabilities()?.tools).toBeDefined();
    const { version } = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { version: string };
    expect(serverStderr.join('')).toContain(`Starting Mindbody MCP Server v${version}\n`);
    expect(serverStderr.join('')).toContain(`Mindbody MCP Server v${version} started (STDIO)`);
  });
});

describe('tools/list', () => {
  itE2E('advertises exactly the expected tool set', async () => {
    const { tools } = await client.listTools();
    expect(Array.isArray(tools)).toBe(true);
    expect(tools).toHaveLength(EXPECTED_TOOL_NAMES.length);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...EXPECTED_TOOL_NAMES].sort());
  });

  itE2E('exposes a boolean test argument on every dry-run-capable write tool, and on no other tool', async () => {
    const { tools } = await client.listTools();
    const testArgumentTypes = tools.flatMap((tool) => {
      const properties = (tool.inputSchema as { properties?: Record<string, { type?: unknown }> }).properties ?? {};
      return properties.test ? [[tool.name, properties.test.type]] : [];
    });
    expect(Object.fromEntries(testArgumentTypes)).toEqual({
      addAppointment: 'boolean',
      addClientToClass: 'boolean',
      addClientToEnrollment: 'boolean',
      addContactLog: 'boolean',
      cancelAppointments: 'boolean',
      checkoutShoppingCart: 'boolean',
      updateAppointment: 'boolean',
    });
  });

  itE2E('B107: updateAppointment names the statuses that refuse applyPayment, not the clock', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((entry) => entry.name === 'updateAppointment');
    const properties = tool!.inputSchema.properties as Record<string, { description: string }>;
    expect(properties.applyPayment.description).toContain('Completed or NoShow');
    expect(properties.applyPayment.description).not.toContain('already taken place');
  });

  itE2E('B110: getEnrollments does not send callers to a getClasses filter that does not exist', async () => {
    const { tools } = await client.listTools();
    const getClasses = tools.find((entry) => entry.name === 'getClasses');
    expect(Object.keys(getClasses!.inputSchema.properties ?? {})).not.toContain('classScheduleIds');
    const getEnrollments = tools.find((entry) => entry.name === 'getEnrollments');
    expect(getEnrollments!.description).not.toContain('getClasses with classScheduleIds');
    expect(getEnrollments!.description).toContain('getClasses has no enrollment filter');
  });

  itE2E('tells callers that sale times are site-local, not UTC (#132)', async () => {
    const { tools } = await client.listTools();
    for (const name of ['getSales', 'getSale', 'getClientPurchases']) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool, `${name} must be registered`).toBeDefined();
      expect(tool!.description).toContain('site-local');
      expect(tool!.description).toContain('do not convert');
    }
  });

  itE2E('gives every tool a unique, well-formed name and a non-empty description', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-zA-Z][a-zA-Z0-9_]*$/);
      expect(typeof tool.description).toBe('string');
      expect(tool.description!.trim().length).toBeGreaterThan(0);
    }
  });

  itE2E('declares every required field inside properties', async () => {
    const { tools } = await client.listTools();
    for (const tool of tools as ToolDescriptor[]) {
      const schema = tool.inputSchema as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      const properties = schema.properties ?? {};

      for (const required of schema.required ?? []) {
        expect(
          Object.keys(properties),
          `${tool.name} requires "${required}" but does not declare it in properties`
        ).toContain(required);
      }
    }
  });
});

const VISITS_TOOL_CALLS_PER_OAUTH_CASE = 3;
const LOCATION_CATALOGUE_PAGES = 1;
const STAFF_CATALOGUE_PAGES = Math.ceil(STUB_FIXTURES.staff.length / STUB_PAGE_CAPS.staff);
const API_REQUESTS_FOR_VISITS_CALLS_WITH_NAME_CATALOGUES =
  VISITS_TOOL_CALLS_PER_OAUTH_CASE + LOCATION_CATALOGUE_PAGES + STAFF_CATALOGUE_PAGES;
const ISSUES_SAVED_BY_PARALLEL_CATALOGUE_READS_SHARING_ONE = 1;

describe('OAuth user token — issue, attach, cache', () => {
  itE2E('acquires the user token from the stub once, caches it, and sends it on every API call, catalogue reads included', async () => {
    const tokenRequestsBefore = stub.tokenRequests.length;
    stub.resetLog();

    for (const clientId of ['e2e-oauth-a', 'e2e-oauth-b', 'e2e-oauth-c']) {
      const result = await client.callTool({
        name: 'getClientVisits',
        arguments: { clientId, startDate: '2026-03-01', endDate: '2026-03-04' },
      });
      expect(result.isError).toBeFalsy();
    }

    expect(stub.tokenRequests.length - tokenRequestsBefore).toBe(1);
    const [tokenRequest] = stub.tokenRequests.slice(tokenRequestsBefore);
    expect(tokenRequest.path).toBe(OAUTH_ISSUE_PATH);
    expect(tokenRequest.headers['api-key']).toBe(STUB_FIXTURES.apiKey);
    expect(tokenRequest.headers.siteid).toBe(STUB_FIXTURES.siteId);
    expect(tokenRequest.body).toEqual({
      Username: STUB_FIXTURES.sourceName,
      Password: STUB_FIXTURES.sourcePassword,
    });

    const apiRequests = apiRequestsOf(stub);
    expect(apiRequests).toHaveLength(API_REQUESTS_FOR_VISITS_CALLS_WITH_NAME_CATALOGUES);
    for (const request of apiRequests) {
      expect(request.headers.authorization).toBe(`Bearer ${STUB_FIXTURES.accessToken}`);
      expect(request.headers['api-key']).toBe(STUB_FIXTURES.apiKey);
      expect(request.headers.siteid).toBe(STUB_FIXTURES.siteId);
    }
  });
});

const EXPIRY_INSIDE_60S_SKEW_MS = 30_000;

describe('OAuth user token — expiry skew (60s)', () => {
  let skewStub: MindbodyStub;
  let skewServer: ScopedServer;

  beforeAll(async () => {
    skewStub = await MindbodyStub.start();
    skewStub.setTokenResponder((attempt) => ({
      status: 200,
      body: {
        TokenType: 'Bearer',
        AccessToken: `${STUB_FIXTURES.accessToken}-${attempt}`,
        Expires: new Date(Date.now() + EXPIRY_INSIDE_60S_SKEW_MS).toISOString(),
      },
    }));
    skewServer = await startScopedServer(
      buildStubEnv({ apiUrl: skewStub.apiUrl, scratchDir }),
      scratchDir
    );
  });

  afterAll(async () => {
    try {
      await skewServer?.stop();
    } finally {
      await skewStub?.close();
    }
  });

  itE2E('discards a token inside the 60s skew window and issues a fresh one per call, shared only by the two parallel catalogue reads', async () => {
    const before = skewStub.tokenRequests.length;
    skewStub.resetLog();

    for (const clientId of ['skew-1', 'skew-2', 'skew-3']) {
      const result = await skewServer.client.callTool({
        name: 'getClientVisits',
        arguments: { clientId, startDate: '2026-03-01', endDate: '2026-03-04' },
      });
      expect(result.isError).toBeFalsy();
    }

    expect(skewStub.tokenRequests.length - before).toBe(
      API_REQUESTS_FOR_VISITS_CALLS_WITH_NAME_CATALOGUES - ISSUES_SAVED_BY_PARALLEL_CATALOGUE_READS_SHARING_ONE
    );

    const apiRequests = apiRequestsOf(skewStub);
    expect(apiRequests).toHaveLength(API_REQUESTS_FOR_VISITS_CALLS_WITH_NAME_CATALOGUES);
    expect(apiRequests.map((request) => request.headers.authorization)).toEqual([
      `Bearer ${STUB_FIXTURES.accessToken}-1`,
      `Bearer ${STUB_FIXTURES.accessToken}-2`,
      `Bearer ${STUB_FIXTURES.accessToken}-2`,
      `Bearer ${STUB_FIXTURES.accessToken}-3`,
      `Bearer ${STUB_FIXTURES.accessToken}-4`,
      `Bearer ${STUB_FIXTURES.accessToken}-5`,
    ]);

    for (const tokenRequest of skewStub.tokenRequests.slice(before)) {
      expect(tokenRequest.path).toBe(OAUTH_ISSUE_PATH);
      expect(tokenRequest.headers['api-key']).toBe(STUB_FIXTURES.apiKey);
      expect(tokenRequest.headers.siteid).toBe(STUB_FIXTURES.siteId);
      expect(tokenRequest.body).toEqual({
        Username: STUB_FIXTURES.sourceName,
        Password: STUB_FIXTURES.sourcePassword,
      });
    }
  }, 20_000);
});

describe('OAuth user token — 23-hour fallback when Expires is absent', () => {
  let fallbackStub: MindbodyStub;
  let fallbackServer: ScopedServer;

  beforeAll(async () => {
    fallbackStub = await MindbodyStub.start();
    fallbackStub.setTokenResponder((attempt) => ({
      status: 200,
      body: {
        TokenType: 'Bearer',
        AccessToken: `${STUB_FIXTURES.accessToken}-${attempt}`,
      },
    }));
    fallbackServer = await startScopedServer(
      buildStubEnv({ apiUrl: fallbackStub.apiUrl, scratchDir }),
      scratchDir
    );
  });

  afterAll(async () => {
    try {
      await fallbackServer?.stop();
    } finally {
      await fallbackStub?.close();
    }
  });

  itE2E('still issues a token, uses it, and caches it rather than re-issuing (one issue across three calls)', async () => {
    const before = fallbackStub.tokenRequests.length;
    fallbackStub.resetLog();

    for (const clientId of ['fallback-1', 'fallback-2', 'fallback-3']) {
      const result = await fallbackServer.client.callTool({
        name: 'getClientVisits',
        arguments: { clientId, startDate: '2026-03-01', endDate: '2026-03-04' },
      });
      expect(result.isError).toBeFalsy();
    }

    expect(fallbackStub.tokenRequests.length - before).toBe(1);

    const apiRequests = apiRequestsOf(fallbackStub);
    expect(apiRequests).toHaveLength(API_REQUESTS_FOR_VISITS_CALLS_WITH_NAME_CATALOGUES);
    for (const request of apiRequests) {
      expect(request.headers.authorization).toBe(`Bearer ${STUB_FIXTURES.accessToken}-1`);
    }
  }, 20_000);
});

describe('OAuth user token — failure fallback', () => {
  let failedStub: MindbodyStub;
  let failedServer: ScopedServer;

  beforeAll(async () => {
    failedStub = await MindbodyStub.start();
    failedStub.setTokenResponder(() => ({
      status: 403,
      body: { Error: { Code: 'AccessDenied', Message: 'Stub refused to issue a token' } },
    }));
    failedServer = await startScopedServer(
      buildStubEnv({ apiUrl: failedStub.apiUrl, scratchDir }),
      scratchDir
    );
  });

  afterAll(async () => {
    try {
      await failedServer?.stop();
    } finally {
      await failedStub?.close();
    }
  });

  itE2E('fails closed when the token is refused (403, not retried), retries the issue on each call, and sends no API request', async () => {
    const before = failedStub.tokenRequests.length;
    failedStub.resetLog();

    for (const clientId of ['failed-1', 'failed-2', 'failed-3', 'failed-4', 'failed-5']) {
      const result = await failedServer.client.callTool({
        name: 'getClientVisits',
        arguments: { clientId, startDate: '2026-03-01', endDate: '2026-03-04' },
      });
      expect(result.isError, 'the tool reports an error and returns no data').toBe(true);
      expect(JSON.stringify(result.content)).toContain('user token request failed (403)');
    }

    expect(failedStub.tokenRequests.length - before, 'no latch: one issue attempt per call').toBe(5);
    expect(apiRequestsOf(failedStub), 'nothing reached the API without a user token').toHaveLength(0);
  }, 20_000);
});

describe('OAuth user token — no source credentials (src/index.ts will not start without them, so auth.ts is driven by tests/support/auth-harness.ts)', () => {
  itE2E('refuses to call Mindbody without a user token, and never touches /usertoken/issue', async () => {
    const bareStub = await MindbodyStub.start();
    try {
      const env = buildStubEnv({
        apiUrl: bareStub.apiUrl,
        scratchDir,
        omit: ['MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'],
      });
      env.AUTH_HARNESS_CALLS = '3';
      expect(env.MINDBODY_SOURCE_NAME).toBeUndefined();
      expect(env.MINDBODY_SOURCE_PASSWORD).toBeUndefined();

      const proc = Bun.spawn([BUN_BINARY, 'run', AUTH_HARNESS_ENTRY], {
        cwd: scratchDir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(stderr).toBe('');
      expect(exitCode).toBe(0);

      const line = stdout.split('\n').find((entry) => entry.startsWith('AUTH_HARNESS_RESULT'));
      expect(line).toBeDefined();
      const report = JSON.parse(line!.slice('AUTH_HARNESS_RESULT'.length).trim());

      expect(report.apiCalls).toBe(0);
      expect(report.apiOk).toBe(false);
      expect(report.error).toContain('refusing to call Mindbody without a user token');

      expect(bareStub.tokenRequests).toHaveLength(0);
      expect(apiRequestsOf(bareStub)).toHaveLength(0);
    } finally {
      await bareStub.close();
    }
  }, 20_000);

  itE2E('but the MCP server itself refuses to start without source credentials, so it never reaches that auth.ts guard', async () => {
    const proc = Bun.spawn([BUN_BINARY, 'run', SERVER_ENTRY], {
      cwd: scratchDir,
      env: buildStubEnv({
        apiUrl: stub.apiUrl,
        scratchDir,
        omit: ['MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'],
      }),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Missing required environment variable: MINDBODY_SOURCE_NAME');
  }, 20_000);
});

const UNROUTABLE_RFC5737_ADDRESS = '192.0.2.1';
const REFUSED_NOT_TIMED_OUT_BOUND_MS = 2_000;

describe('egress trap', () => {
  itE2E('any non-loopback destination is refused at the loopback proxy, in milliseconds', async () => {
    expect(new URL(childEnv.HTTPS_PROXY).hostname).toBe('127.0.0.1');
    expect(childEnv.NO_PROXY).toBe('127.0.0.1,localhost');

    const trapPortRefusesRawTcpBypassingAmbientProxy = await new Promise<boolean>((done) => {
      const { hostname, port } = new URL(childEnv.HTTPS_PROXY);
      const probe = connect({ host: hostname, port: Number(port) });
      probe.once('connect', () => {
        probe.destroy();
        done(false);
      });
      probe.once('error', () => done(true));
    });
    expect(trapPortRefusesRawTcpBypassingAmbientProxy).toBe(true);

    const startedAt = Date.now();
    const proc = Bun.spawn(
      [
        BUN_BINARY,
        '-e',
        `try { await fetch('https://${UNROUTABLE_RFC5737_ADDRESS}/'); console.log('RESOLVED'); } catch { console.log('BLOCKED'); }`,
      ],
      { cwd: scratchDir, env: childEnv, stdout: 'pipe', stderr: 'pipe' }
    );
    const [exitCode, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
    ]);

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe('BLOCKED');
    expect(Date.now() - startedAt).toBeLessThan(REFUSED_NOT_TIMED_OUT_BOUND_MS);
  }, 20_000);
});

describe('domain — clients (read and write)', () => {
  itE2E('getClients maps the search filter, client records and total', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClients',
      arguments: { searchText: 'Hopper' },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalClients).toBe(1);
    expect(payload.clients).toHaveLength(1);

    expect(payload.clients[0], 'each field comes from a differently named Mindbody property').toMatchObject({
      id: STUB_FIXTURES.client.Id,
      firstName: 'Grace',
      lastName: 'Hopper',
      email: STUB_FIXTURES.client.Email,
      phone: STUB_FIXTURES.client.MobilePhone,
      birthDate: '1985-12-09',
      addressLine1: STUB_FIXTURES.client.AddressLine1,
      city: 'Arlington',
      state: 'VA',
      postalCode: '22201',
      country: 'US',
      isProspect: false,
      isOptedIn: true,
      createdDate: STUB_FIXTURES.client.CreationDate,
      status: 'Active',
      membershipIcon: 4,
    });
    expect(payload.clients[0].liability).toEqual({
      isReleased: true,
      agreedDate: '2024-01-15',
    });
    expect(payload.clients[0].emergencyContact).toEqual({
      name: 'Alan Turing',
      phone: '555-0199',
      relationship: 'Spouse',
    });

    const [request] = stub.requestsTo(CLIENTS_PATH, 'GET');
    expect(request.query.SearchText).toBe('Hopper');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('getClients applies the prospect filter, which changes both the set and the total', async () => {
    stub.resetLog();

    const result = await client.callTool({ name: 'getClients', arguments: { isProspect: true } });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalClients).toBe(1);
    expect(payload.clients).toHaveLength(1);
    expect(payload.clients[0], 'no LiabilityRelease on the prospect, so no partial liability object').toMatchObject({
      id: STUB_FIXTURES.prospectId,
      firstName: 'Alan',
      lastName: 'Turing',
      isProspect: true,
      isOptedIn: false,
      status: 'Lead',
      membershipIcon: 0,
    });
    expect(payload.clients[0].liability).toBeUndefined();
    expect(payload.clients[0].emergencyContact).toBeUndefined();

    const [request] = stub.requestsTo(CLIENTS_PATH, 'GET');
    expect(request.query.IsProspect).toBe('true');
    expect(request.query.SearchText).toBeUndefined();
  });

  itE2E('addClient POSTs the mapped body and returns the created client', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'addClient',
      arguments: {
        firstName: 'Katherine',
        lastName: 'Johnson',
        email: 'kj@example.invalid',
        mobilePhone: '555-0130',
        birthDate: '1990-08-26',
        addressLine1: '9 Orbit Road',
        city: 'Hampton',
        state: 'VA',
        postalCode: '23666',
        country: 'US',
        emergencyContactName: 'Mary Jackson',
        emergencyContactPhone: '555-0131',
        emergencyContactRelationship: 'Friend',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload).toEqual({
      success: true,
      client: {
        id: 'c-2001',
        firstName: 'Katherine',
        lastName: 'Johnson',
        email: 'kj@example.invalid',
      },
      message: 'Client successfully created',
    });

    const [post] = stub.requestsTo('/public/v6/client/addclient', 'POST');
    expect(post.body, 'sendAccountEmails defaults to true').toEqual({
      FirstName: 'Katherine',
      LastName: 'Johnson',
      Email: 'kj@example.invalid',
      MobilePhone: '555-0130',
      BirthDate: '1990-08-26',
      Birthday: '1990-08-26',
      AddressLine1: '9 Orbit Road',
      City: 'Hampton',
      State: 'VA',
      PostalCode: '23666',
      Country: 'US',
      EmergencyContactInfoName: 'Mary Jackson',
      EmergencyContactInfoPhone: '555-0131',
      EmergencyContactInfoRelationship: 'Friend',
      MobileNumber: '555-0130',
      ReferredBy: 'MindbodyMCP',
      SendAccountEmails: true,
      Street: '9 Orbit Road',
    });
    expect(post.headers['content-type']).toBe('application/json');
  });

  itE2E('updateClient sends only the changed fields and echoes the updated record', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'updateClient',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        updates: {
          firstName: 'Grace B',
          city: 'Arlington Falls',
          mobilePhone: '555-0115',
          sendAccountEmails: false,
        },
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload).toEqual({
      success: true,
      client: {
        id: STUB_FIXTURES.clientId,
        firstName: 'Grace B',
        lastName: STUB_FIXTURES.client.LastName,
        email: STUB_FIXTURES.client.Email,
      },
      message: 'Client successfully updated',
    });

    const [post] = stub.requestsTo('/public/v6/client/updateclient', 'POST');
    expect(post.body, 'fields nested under Client, CrossRegionalUpdate false (D-6), only the changed keys, sendAccountEmails false kept').toEqual({
      Client: {
        Id: STUB_FIXTURES.clientId,
        FirstName: 'Grace B',
        MobilePhone: '555-0115',
        City: 'Arlington Falls',
        SendAccountEmails: false,
      },
      CrossRegionalUpdate: false,
    });
  });

  itE2E('getClientVisits returns both visits and separates attended from late-cancelled', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientVisits',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        startDate: '2026-03-01',
        endDate: '2026-03-04',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalVisits).toBe(2);
    expect(payload.visits[0]).toMatchObject({
      id: STUB_FIXTURES.visitAttended.Id,
      classId: 101,
      className: 'Vinyasa Flow',
      startTime: '2026-03-02T09:00:00',
      endTime: '2026-03-02T10:00:00',
      location: 'E2E Main Studio',
      instructor: 'Ada Lovelace',
      signedIn: true,
      webSignup: false,
      lateCancel: false,
      serviceId: 5,
      serviceName: 'Drop-in',
    });
    expect(payload.visits[1]).toMatchObject({
      id: STUB_FIXTURES.visitLateCancelled.Id,
      signedIn: false,
      webSignup: true,
      lateCancel: true,
      location: 'E2E Annex',
    });

    expect(payload.summary.totalAttended, 'three distinct counts from SignedIn/LateCancelled').toBe(1);
    expect(payload.summary.totalLateCancels).toBe(1);
    expect(payload.summary.totalNoShows).toBe(0);
    expect(payload.summary.byLocation, 'only attended visits feed the roll-ups').toEqual({ 'E2E Main Studio': 1 });
    expect(payload.summary.byClassType).toEqual({ 'Vinyasa Flow': 1 });
    expect(payload.summary.byInstructor).toEqual({ 'Ada Lovelace': 1 });

    const [request] = stub.requestsTo(CLIENT_VISITS_PATH, 'GET');
    expect(request.query.ClientId).toBe(STUB_FIXTURES.clientId);
    expect(request.query.StartDate).toBe('2026-03-01');
    expect(request.query.EndDate).toBe('2026-03-04');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('getClientAccountBalances returns the balance and each stored card', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientAccountBalances',
      arguments: { clientId: STUB_FIXTURES.clientId },
    });
    expect(result.isError).toBeFalsy();

    expect(resultJson(result), 'a negative balance is kept, and there is one stored card (C-17)').toEqual({
      accountBalance: -42.5,
      creditCard: { cardType: 'Visa', lastFour: '4242' },
    });

    const [request] = stub.requestsTo('/public/v6/client/clientaccountbalances', 'GET');
    expect(request.query['ClientIds[]']).toBe(STUB_FIXTURES.clientId);
  });

  itE2E('addClientArrival POSTs the check-in and reports arrivalAdded', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'addClientArrival',
      arguments: { clientId: STUB_FIXTURES.clientId, locationId: 1 },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({
      success: true,
      arrivalAdded: true,
      message: 'Client checked in successfully',
    });

    const posts = stub.requestsTo('/public/v6/client/addarrival', 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ ClientId: STUB_FIXTURES.clientId, LocationId: 1 });
  });

  itE2E('B131: addClientArrival reports a failure when Mindbody adds no arrival', async () => {
    stub.setFault('POST', '/public/v6/client/addarrival', { status: 200, body: { ArrivalAdded: false } });
    try {
      const result = await client.callTool({
        name: 'addClientArrival',
        arguments: { clientId: STUB_FIXTURES.clientId, locationId: 1 },
      });
      expect(resultJson(result)).toEqual({
        success: false,
        arrivalAdded: false,
        message: 'Mindbody added no arrival. The client was not checked in.',
      });
    } finally {
      stub.clearFaults();
    }
  });

  itE2E('B131: addClientArrival reports an unknown outcome when Mindbody does not say whether the arrival was added', async () => {
    stub.resetLog();
    stub.setFault('POST', '/public/v6/client/addarrival', { status: 200, body: {} });
    try {
      const result = await client.callTool({
        name: 'addClientArrival',
        arguments: { clientId: STUB_FIXTURES.clientId, locationId: 1 },
      });
      expect(resultJson(result)).toEqual({
        success: false,
        message:
          'Mindbody did not say whether the arrival was added, so the outcome is unknown. ' +
          'Check in Mindbody whether the client was checked in before retrying.',
      });
      expect(stub.requestsTo('/public/v6/client/addarrival', 'POST')).toHaveLength(1);
    } finally {
      stub.clearFaults();
    }
  });

  itE2E('B131: addClientArrival reports an unknown outcome when Mindbody answers 500, and posts once', async () => {
    stub.resetLog();
    stub.setFault('POST', '/public/v6/client/addarrival', {
      status: 500,
      body: { Error: { Message: 'boom', Code: 'ServerError' } },
    });
    try {
      const result = await client.callTool({
        name: 'addClientArrival',
        arguments: { clientId: STUB_FIXTURES.clientId, locationId: 1 },
      });
      const reported = resultJson(result) as Record<string, unknown>;
      expect(Object.keys(reported).sort()).toEqual(['message', 'success']);
      expect(reported.success).toBe(false);
      expect(reported.message).toContain('the outcome is unknown');
      expect(reported.message).toContain('Mindbody API Error: boom (Code: ServerError)');
      expect(stub.requestsTo('/public/v6/client/addarrival', 'POST')).toHaveLength(1);
    } finally {
      stub.clearFaults();
    }
  });
});

describe('domain — contact logs (read and write)', () => {
  itE2E('getClientContactLogs returns every page, with createdBy staff ID and name on each row', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientContactLogs',
      arguments: { clientId: STUB_FIXTURES.clientId },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalContactLogs).toBe(CONTACT_LOG_FIXTURES.ids.length);
    expect(payload.contactLogs.map((row: any) => row.id)).toEqual([...CONTACT_LOG_FIXTURES.ids]);
    expect(payload.contactLogs[0]).toEqual({
      id: CONTACT_LOG_FIXTURES.ids[0],
      text: `Contact log ${CONTACT_LOG_FIXTURES.ids[0]}`,
      contactMethod: 'Email',
      contactName: 'Grace Hopper',
      createdDateTime: '2026-03-01T09:00:00',
      followupByDate: '2026-03-11T09:00:00',
      createdBy: { id: 42, name: 'Ada Lovelace' },
    });
    expect(payload.contactLogs[1].createdBy).toEqual({ id: 43, name: 'Charles Babbage' });
    for (const row of payload.contactLogs) {
      expect(Number.isInteger(row.createdBy.id)).toBe(true);
      expect(typeof row.createdBy.name).toBe('string');
      expect(row.createdBy.name.length).toBeGreaterThan(0);
    }
    expect(payload.contactLogs.map((row: any) => row.id)).not.toContain(
      CONTACT_LOG_FIXTURES.otherClientLogId
    );

    const requests = stub.requestsTo(CONTACT_LOGS_PATH, 'GET');
    expect(requests.map((request) => request.query.Offset)).toEqual([
      '0',
      String(STUB_PAGE_CAPS.contactLogs),
    ]);
    for (const request of requests) {
      expect(request.query.ClientId).toBe(STUB_FIXTURES.clientId);
      expect(request.query.StartDate).toBe(CONTACT_LOG_START_DATE);
      expect(request.query.EndDate).toBe(CONTACT_LOG_END_DATE);
      expect(request.query.Limit).toBe('200');
    }
  });

  itE2E('addContactLog sends the documented body, returns the new log ID, and the log reads back with its CreatedBy', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'addContactLog',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        contactMethod: 'Phone',
        text: 'Follow up about the class pack',
        isComplete: true,
      },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(Number.isInteger(payload.id)).toBe(true);
    expect(payload.id).toBeGreaterThan(CONTACT_LOG_FIXTURES.otherClientLogId);
    expect(payload.dryRun).toBeUndefined();

    const posts = stub.requestsTo(ADD_CONTACT_LOG_PATH, 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({
      ClientId: STUB_FIXTURES.clientId,
      ContactMethod: 'Phone',
      Text: 'Follow up about the class pack',
      IsComplete: true,
    });

    const readBack = await client.callTool({
      name: 'getClientContactLogs',
      arguments: { clientId: STUB_FIXTURES.clientId },
    });
    const added = resultJson(readBack).contactLogs.find((row: any) => row.id === payload.id);
    expect(added).toMatchObject({
      id: payload.id,
      text: 'Follow up about the class pack',
      contactMethod: 'Phone',
      createdBy: { id: 42, name: 'Ada Lovelace' },
    });

    const cleanup = await client.callTool({
      name: 'deleteContactLog',
      arguments: { clientId: STUB_FIXTURES.clientId, contactLogId: payload.id },
    });
    expect(resultJson(cleanup).success).toBe(true);
  });

  itE2E('addContactLog with test: true sends Test: true, returns dryRun: true and no ID, and saves nothing', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'addContactLog',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        contactMethod: 'Email',
        text: 'Dry run only',
        test: true,
      },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.dryRun).toBe(true);
    expect('id' in payload).toBe(false);
    expect(payload.message).toContain('CreatedBy');

    const posts = stub.requestsTo(ADD_CONTACT_LOG_PATH, 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({
      ClientId: STUB_FIXTURES.clientId,
      ContactMethod: 'Email',
      Text: 'Dry run only',
      Test: true,
    });

    const readBack = await client.callTool({
      name: 'getClientContactLogs',
      arguments: { clientId: STUB_FIXTURES.clientId },
    });
    expect(resultJson(readBack).contactLogs.map((row: any) => row.text)).not.toContain('Dry run only');
  });

  itE2E('deleteContactLog refuses a log that is not on the given client, with no DELETE sent', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'deleteContactLog',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        contactLogId: CONTACT_LOG_FIXTURES.otherClientLogId,
      },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain('not on client');
    expect(stub.requestsTo(CONTACT_LOGS_PATH, 'GET').length).toBeGreaterThan(0);
    expect(stub.requestsTo(DELETE_CONTACT_LOG_PATH, 'DELETE')).toHaveLength(0);
  });

  itE2E('deleteContactLog deletes a log found on the client, and a re-read no longer lists it', async () => {
    stub.resetLog();
    const targetId = CONTACT_LOG_FIXTURES.ids[2];
    const result = await client.callTool({
      name: 'deleteContactLog',
      arguments: { clientId: STUB_FIXTURES.clientId, contactLogId: targetId },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({
      success: true,
      deleted: true,
      contactLogId: targetId,
      message: `Deleted contact log ${targetId} for client ${STUB_FIXTURES.clientId}`,
    });

    const deletes = stub.requestsTo(DELETE_CONTACT_LOG_PATH, 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].query.ClientId).toBe(STUB_FIXTURES.clientId);
    expect(deletes[0].query.ContactLogId).toBe(String(targetId));

    const readBack = await client.callTool({
      name: 'getClientContactLogs',
      arguments: { clientId: STUB_FIXTURES.clientId },
    });
    expect(resultJson(readBack).contactLogs.map((row: any) => row.id)).not.toContain(targetId);
  });
});

describe('domain — orders (read and write)', () => {
  itE2E('getPackages sums classCount and price from the bundled services', async () => {
    stub.resetLog();

    const result = await client.callTool({ name: 'getPackages', arguments: { locationId: 1 } });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalPackages).toBe(1);
    expect(payload.packages[0], 'classCount and price are summed from Services[] (C-20)').toEqual({
      id: 601,
      name: 'Unlimited Month',
      discountPercentage: 0,
      classCount: 10,
      price: 149,
      sellOnline: true,
      services: [
        {
          id: 501,
          name: '10 Class Pack',
          count: 10,
          price: 149,
          onlinePrice: 149,
        },
      ],
      products: [{ id: 701, name: 'Cork Yoga Mat' }],
    });

    const [request] = stub.requestsTo('/public/v6/sale/packages', 'GET');
    expect(request.query.LocationId).toBe('1');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('getProducts maps the descriptions, category ids and colour/size objects', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getProducts',
      arguments: { searchText: 'mat' },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalProducts, 'the total comes from PaginationResponse, not the array length').toBe(1);
    expect(payload.products).toHaveLength(1);
    expect(payload.products[0], 'category ids, not names (C-21)').toEqual({
      id: 701,
      name: 'Cork Yoga Mat',
      price: 60,
      onlinePrice: 55,
      description: 'Natural cork, three-ply',
      longDescription: 'A three-ply natural cork mat, 4mm thick.',
      categoryId: 32,
      subCategoryId: 33,
      color: 'Natural',
      size: 'Standard',
      taxIncludedAmount: 0,
      taxRate: 0.07,
    });

    const [request] = stub.requestsTo('/public/v6/sale/products', 'GET');
    expect(request.query.SearchText).toBe('mat');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('getContracts flattens the autopay schedule and the intro offer', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getContracts',
      arguments: { locationId: 1, soldOnline: true },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalContracts).toBe(1);
    expect(payload.contracts[0]).toEqual({
      id: 801,
      name: 'Gold Unlimited',
      description: 'Gold tier membership',
      assignsMembershipId: 77,
      assignsMembershipName: 'Gold Membership',
      soldOnline: true,
      agreementTerms: 'Cancel with 30 days notice',
      autopaySchedule: {
        frequencyType: 'Monthly',
        frequencyValue: 1,
        frequencyTimeUnit: 'Month',
        recurringPaymentAmountTotal: 149,
      },
      introOffer: 'NewAndReturningConsumer',
    });

    const [request] = stub.requestsTo('/public/v6/sale/contracts', 'GET');
    expect(request.query.SoldOnline).toBe('true');
    expect(request.query.LocationId).toBe('1');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('checkoutShoppingCart builds the item and payment bodies and returns the cart', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'checkoutShoppingCart',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        items: [
          { item: { type: 'Service', metadata: { id: 501 } }, quantity: 1 },
          { item: { type: 'Product', metadata: { id: 701 } }, quantity: 2 },
        ],
        payments: [{ type: 'CreditCard', metadata: { amount: 260, lastFour: '4242' } }],
        promotionCode: 'E2E-SPRING',
        locationId: 1,
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.message).toBe('Checkout completed successfully');
    expect(payload.shoppingCart, 'CartItem shape (C-22): name and price come from Item, taxRate passes through raw').toEqual({
      id: 'cart-1',
      subTotal: 280,
      taxTotal: 0,
      discountTotal: 20,
      grandTotal: 260,
      items: [
        {
          id: 'ci-1',
          name: '10 Class Pack',
          price: 220,
          quantity: 1,
          discountAmount: 20,
          taxRate: 0,
          total: 220,
          appointments: [],
        },
        {
          id: 'ci-2',
          name: 'Cork Yoga Mat',
          price: 60,
          quantity: 1,
          discountAmount: 0,
          taxRate: 0,
          total: 60,
          appointments: [],
        },
      ],
    });
    expect(payload.appointments).toEqual([
      {
        id: 8002,
        status: 'Booked',
        startDateTime: '2026-03-05T10:00:00',
        endDateTime: '2026-03-05T11:00:00',
        notes: 'Booked via cart',
      },
    ]);

    const [post] = stub.requestsTo('/public/v6/sale/checkoutshoppingcart', 'POST');
    expect(post.body).toEqual({
      ClientId: STUB_FIXTURES.clientId,
      Items: [
        { Quantity: 1, Item: { Type: 'Service', Metadata: { Id: 501 } } },
        { Quantity: 2, Item: { Type: 'Product', Metadata: { Id: 701 } } },
      ],
      Payments: [
        { Type: 'CreditCard', Metadata: { Amount: 260 } },
      ],
      InStore: false,
      SendEmail: true,
      PromotionCode: 'E2E-SPRING',
      LocationId: 1,
    });
  });

  itE2E('purchaseContract sends FirstPaymentOccurs=StartDate by default and echoes the contract', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'purchaseContract',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        contractId: 801,
        startDate: '2026-04-01',
        clientSignature: 'Grace B',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.message).toBe('Contract purchased successfully');
    expect(payload.clientContractId, 'the created contract is named by ClientContractId only (C-23)').toBe(902);
    expect(payload.contractId).toBe(801);
    expect(payload.totals).toEqual({ subTotal: 149, discount: 0, tax: 0, total: 149 });

    const [post] = stub.requestsTo('/public/v6/sale/purchasecontract', 'POST');
    expect(post.body).toEqual({
      ClientId: STUB_FIXTURES.clientId,
      ContractId: 801,
      StartDate: '2026-04-01',
      FirstPaymentOccurs: 'StartDate',
      ClientSignature: 'Grace B',
    });
    expect(post.body.UseAccountCredit, 'no UseAccountCredit unless the caller asked').toBeUndefined();
  });

  itE2E('purchaseContract forwards useAccountCredit, the only payment option this server exposes', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'purchaseContract',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        contractId: 801,
        startDate: '2026-04-01',
        locationId: 1,
        useAccountCredit: true,
      },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result).success).toBe(true);

    const [post] = stub.requestsTo('/public/v6/sale/purchasecontract', 'POST');
    expect(post.body.UseAccountCredit).toBe(true);
    expect(post.body.LocationId).toBe(1);
  });

  itE2E('checkoutShoppingCart sends AppointmentIds and lists the reconciled appointment', async () => {
    stub.resetLog();
    const appointmentId = CANCELLATION_FIXTURES.futureBookedA;
    const fixture = cancellationFixture(appointmentId);

    const result = await client.callTool({
      name: 'checkoutShoppingCart',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        items: [
          { item: { type: 'Service', metadata: { id: 501 } }, quantity: 1, appointmentIds: [appointmentId] },
        ],
        payments: [{ type: 'Cash', metadata: { amount: 220 } }],
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.shoppingCart.items).toHaveLength(1);
    expect(payload.shoppingCart.items[0].id, "the cart item's own id; the item it buys is itemId").toBe('ci-1');
    expect(payload.shoppingCart.items[0].appointments).toEqual([appointmentId]);
    expect(payload.appointments).toEqual([
      {
        id: appointmentId,
        status: 'Booked',
        startDateTime: fixture.StartDateTime,
        endDateTime: fixture.EndDateTime,
      },
    ]);

    const [post] = stub.requestsTo('/public/v6/sale/checkoutshoppingcart', 'POST');
    expect(post.body).toEqual({
      ClientId: CANCELLATION_FIXTURES.clientId,
      Items: [
        { Quantity: 1, Item: { Type: 'Service', Metadata: { Id: 501 } }, AppointmentIds: [appointmentId] },
      ],
      Payments: [{ Type: 'Cash', Metadata: { Amount: 220 } }],
      InStore: false,
      SendEmail: true,
    });
  });
});

describe('checkoutShoppingCart reconciling an appointment beside another item', () => {
  const checkoutWithSecondItem = (id: number) => {
    stub.resetLog();
    return client.callTool({
      name: 'checkoutShoppingCart',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        items: [
          { item: { type: 'Service', metadata: { id: 501 } }, quantity: 1, appointmentIds: [CANCELLATION_FIXTURES.futureBookedA] },
          { item: { type: 'Product', metadata: { id } }, quantity: 2 },
        ],
        payments: [{ type: 'Cash', metadata: { amount: 340 } }],
        sendEmail: false,
      },
    });
  };

  itE2E('returns the line for each item sold', async () => {
    const payload = resultJson(await checkoutWithSecondItem(701));
    expect(payload.shoppingCart.items).toMatchObject([
      { id: 'ci-1', name: '10 Class Pack', quantity: 1, total: 220 },
      { id: 'ci-2', name: 'Cork Yoga Mat', quantity: 2, total: 120 },
    ]);
  });

  itE2E('fails when an item is not in the catalogue', async () => {
    const payload = resultJson(await checkoutWithSecondItem(99999));
    expect(payload.success).toBe(false);
    expect(payload.message).toContain('Item 99999 not found');
  });
});

describe('checkoutShoppingCart schema', () => {
  itE2E('says that sendEmail defaults to true', async () => {
    const { tools } = await client.listTools();
    const checkout = tools.find((tool) => tool.name === 'checkoutShoppingCart');
    const properties = checkout?.inputSchema.properties as Record<string, { description?: string }>;
    expect(properties.sendEmail.description).toContain('default true');
  });
});

describe('write tools refuse a non-boolean safety flag before any request', () => {
  const checkout = {
    clientId: STUB_FIXTURES.clientId,
    items: [{ item: { type: 'Service', metadata: { id: 501 } }, quantity: 1 }],
    payments: [{ type: 'Cash', metadata: { amount: 260 } }],
  };
  const booking = {
    clientId: STUB_FIXTURES.clientId,
    staffId: 42,
    locationId: 1,
    sessionTypeId: 9,
    startDateTime: '2099-01-01T10:00:00',
  };
  const flagsByTool: Array<{ name: string; args: Record<string, unknown>; flags: string[] }> = [
    { name: 'checkoutShoppingCart', args: checkout, flags: ['test', 'sendEmail', 'inStore'] },
    { name: 'purchaseContract', args: { clientId: STUB_FIXTURES.clientId, contractId: 5, startDate: '2099-01-01' }, flags: ['useAccountCredit'] },
    { name: 'addClientToClass', args: { clientId: STUB_FIXTURES.clientId, classId: 1 }, flags: ['test', 'requirePayment', 'waitlist'] },
    { name: 'removeClientFromClass', args: { clientId: STUB_FIXTURES.clientId, classId: 1 }, flags: ['lateCancel', 'sendEmail'] },
    { name: 'addClient', args: { firstName: 'Ada', lastName: 'Flag' }, flags: ['sendAccountEmails'] },
    { name: 'addAppointment', args: booking, flags: ['test', 'sendEmail', 'applyPayment', 'staffRequested'] },
    { name: 'updateAppointment', args: { clientId: STUB_FIXTURES.clientId, appointmentId: 1, notes: 'x' }, flags: ['test', 'sendEmail', 'applyPayment'] },
    { name: 'cancelAppointments', args: { clientId: STUB_FIXTURES.clientId, appointmentIds: [1] }, flags: ['test', 'lateCancel', 'sendEmail'] },
    { name: 'cancelClientBooking', args: { clientId: STUB_FIXTURES.clientId, appointmentId: 1 }, flags: ['lateCancel', 'sendEmail'] },
    { name: 'addClientToEnrollment', args: { clientId: STUB_FIXTURES.clientId, classScheduleId: 1 }, flags: ['test', 'sendEmail', 'waitlist'] },
    { name: 'cancelEnrollmentVisits', args: { clientId: STUB_FIXTURES.clientId, visitIds: [1] }, flags: ['lateCancel', 'sendEmail'] },
  ];

  const expectRefusedWithoutRequest = async (name: string, args: Record<string, unknown>, flag: string, bad: unknown) => {
    stub.resetLog();
    const result = await client.callTool({ name, arguments: args });
    expect(resultJson(result).success).toBe(false);
    expect(JSON.stringify(resultJson(result))).toContain(JSON.stringify(`${flag} ${JSON.stringify(bad)} is not a boolean`).slice(1, -1));
    expect(stub.requests).toHaveLength(0);
  };

  for (const { name, args, flags } of flagsByTool) {
    for (const flag of flags) {
      itE2E(`${name} refuses a non-boolean ${flag}`, async () => {
        for (const bad of ['true', 'false', 1, 0, null]) {
          await expectRefusedWithoutRequest(name, { ...args, [flag]: bad }, flag, bad);
        }
      });
    }
  }

  itE2E('updateClient refuses a non-boolean updates.sendAccountEmails', async () => {
    for (const bad of ['true', 'false', 1, 0, null]) {
      const args = { clientId: STUB_FIXTURES.clientId, updates: { firstName: 'Ada', sendAccountEmails: bad } };
      await expectRefusedWithoutRequest('updateClient', args, 'sendAccountEmails', bad);
    }
  });
});

describe('domain — checkout with a custom payment method', () => {
  itE2E('getCustomPaymentMethods lists every method with its id', async () => {
    stub.resetLog();

    const result = await client.callTool({ name: 'getCustomPaymentMethods', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({
      paymentMethods: [
        { id: 13, name: 'AMEX (AirWallex)' },
        { id: 14, name: 'Octopus' },
      ],
      totalPaymentMethods: 2,
    });

    const [request] = stub.requestsTo('/public/v6/sale/custompaymentmethods', 'GET');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('checkoutShoppingCart pays with the looked-up custom method id', async () => {
    stub.resetLog();

    const methods = resultJson(await client.callTool({ name: 'getCustomPaymentMethods', arguments: {} }));
    const amex = methods.paymentMethods.find((m: { name: string }) => m.name === 'AMEX (AirWallex)');

    const result = await client.callTool({
      name: 'checkoutShoppingCart',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        items: [{ item: { type: 'Service', metadata: { id: 501 } }, quantity: 1 }],
        payments: [{ type: 'Custom', metadata: { amount: 220, id: amex.id } }],
        sendEmail: false,
      },
    });
    expect(resultJson(result).success).toBe(true);

    const [post] = stub.requestsTo('/public/v6/sale/checkoutshoppingcart', 'POST');
    expect(post.body.Payments).toEqual([{ Type: 'Custom', Metadata: { Amount: 220, Id: 13 } }]);
  });

  itE2E('checkoutShoppingCart refuses a Custom payment without an id and posts nothing', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'checkoutShoppingCart',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        items: [{ item: { type: 'Service', metadata: { id: 501 } }, quantity: 1 }],
        payments: [{ type: 'Custom', metadata: { amount: 220 } }],
      },
    });
    expect(resultJson(result).success).toBe(false);
    expect(stub.countTo('/public/v6/sale/checkoutshoppingcart', 'POST')).toBe(0);
  });
});

describe('domain — checkout appointment ownership', () => {
  itE2E('checkoutShoppingCart refuses another client\'s appointment and posts nothing', async () => {
    stub.resetLog();
    const foreign = CANCELLATION_FIXTURES.otherClientFutureBooked;

    const result = await client.callTool({
      name: 'checkoutShoppingCart',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        items: [
          { item: { type: 'Service', metadata: { id: 501 } }, quantity: 1, appointmentIds: [CANCELLATION_FIXTURES.futureBookedA, foreign] },
        ],
        payments: [{ type: 'Cash', metadata: { amount: 220 } }],
      },
    });

    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain(`${foreign}: not found for this client`);
    expect(resultText(result)).not.toContain(CANCELLATION_FIXTURES.otherClientId);
    expect(stub.countTo('/public/v6/sale/checkoutshoppingcart', 'POST')).toBe(0);
  });
});

describe('domain — appointments (read and write)', () => {
  itE2E('getStaffAppointments flattens staff, session, location and client', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getStaffAppointments',
      arguments: {
        staffIds: [42],
        locationIds: [1],
        startDate: '2026-03-05',
        endDate: '2026-03-06',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalAppointments, 'totalAppointments comes from PaginationResponse.TotalResults').toBe(1);
    expect(payload.appointments).toHaveLength(1);
    expect(payload.appointments[0], 'an Appointment carries ClientId only, confirmed comes from Status, names from the catalogues (C-1)').toEqual({
      id: 8001,
      status: 'Confirmed',
      staffId: 42,
      staffName: 'Ada Lovelace',
      sessionTypeId: 9,
      sessionTypeName: 'Personal Training',
      locationId: 1,
      locationName: 'E2E Main Studio',
      startDateTime: '2026-03-05T10:00:00',
      endDateTime: '2026-03-05T11:00:00',
      clientId: STUB_FIXTURES.clientId,
      notes: 'Bring a mat',
      staffRequested: true,
      providerId: 'prov-1',
      duration: 60,
      confirmed: true,
      firstAppointment: false,
    });

    const [request] = stub.requestsTo('/public/v6/appointment/staffappointments', 'GET');
    expect(request.query['StaffIds[]']).toBe('42');
    expect(request.query['LocationIds[]']).toBe('1');
    expect(request.query.StartDate).toBe('2026-03-05');
    expect(request.query.EndDate).toBe('2026-03-06');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('getStaffAppointments defaults its date window to the site calendar date', async () => {
    stub.resetLog();
    const before = siteDateString(new Date(), STUB_FIXTURES.siteTimeZone);
    const result = await client.callTool({
      name: 'getStaffAppointments',
      arguments: { staffIds: [42] },
    });
    const after = siteDateString(new Date(), STUB_FIXTURES.siteTimeZone);
    expect(result.isError).toBeFalsy();

    const [request] = stub.requestsTo(STAFF_APPOINTMENTS_PATH, 'GET');
    expect([before, after]).toContain(request.query.StartDate);
    const start = request.query.StartDate;
    expect(request.query.EndDate).toBe(addDays(start, 7));
  });

  itE2E('B126: getBookableItems returns the availability window with its last permitted start', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getBookableItems',
      arguments: {
        sessionTypeIds: [9],
        locationIds: [1],
        startDate: '2026-03-08',
        endDate: '2026-03-09',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalItems).toBe(1);
    expect(payload.bookableItems[0]).toEqual({
      scheduledItemId: 3001,
      staffId: 42,
      staffName: 'Ada Lovelace',
      sessionTypeId: 9,
      sessionTypeName: 'Personal Training',
      locationId: 1,
      locationName: 'E2E Main Studio',
      startDateTime: '2026-03-08T09:00:00',
      endDateTime: '2026-03-08T10:00:00',
      bookableEndDateTime: '2026-03-08T09:55:00',
    });

    const [request] = stub.requestsTo('/public/v6/appointment/bookableitems', 'GET');
    expect(request.query['SessionTypeIds[]']).toBe('9');
    expect(request.query['LocationIds[]']).toBe('1');
    expect(request.query.StartDate).toBe('2026-03-08');
    expect(request.query.EndDate).toBe('2026-03-09');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('getActiveSessionTimes returns the plain time strings, overall and per session type', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getActiveSessionTimes',
      arguments: {
        scheduleType: 'Appointment',
        sessionTypeIds: [23, 9],
        startTime: '06:00:00',
        endTime: '08:00:00',
        days: ['Monday', 'Tuesday'],
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload).toEqual({
      activeTimes: ['06:00:00', '06:30:00', '07:00:00', '07:30:00'],
      bySessionType: [
        { sessionTypeId: 23, activeTimes: ['06:00:00', '06:30:00', '07:00:00'] },
        { sessionTypeId: 9, activeTimes: ['07:00:00', '07:30:00'] },
      ],
      totalActiveTimes: 4,
    });

    const [request] = stub.requestsTo('/public/v6/appointment/activesessiontimes', 'GET');
    expect(request.query.ScheduleType).toBe('Appointment');
    expect(request.queryAll['SessionTypeIds[]']).toEqual(['23', '9']);
    expect(request.query.StartTime).toBe('06:00:00');
    expect(request.query.EndTime).toBe('08:00:00');
    expect(request.queryAll['Days[]'], 'Days is not a parameter of this endpoint (C-3)').toBeUndefined();
    expect(request.query.Days).toBeUndefined();
  });

  itE2E('addAppointment POSTs the booking and surfaces the response message', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'addAppointment',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        staffId: 42,
        locationId: 1,
        sessionTypeId: 9,
        startDateTime: '2026-03-06T09:00:00',
        notes: 'First session',
        sendEmail: true,
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.message, "the stub's own Message, not the tool's fallback").toBe('Appointment created for Grace');
    expect(payload.appointment).toEqual({
      id: 8003,
      status: 'Booked',
      startDateTime: '2026-03-06T09:00:00',
      endDateTime: '2026-03-06T10:00:00',
      duration: 60,
      staffName: 'Ada Lovelace',
      sessionTypeId: 9,
      locationId: 1,
    });

    const [post] = stub.requestsTo('/public/v6/appointment/addappointment', 'POST');
    expect(post.body).toEqual({
      ClientId: STUB_FIXTURES.clientId,
      StaffId: 42,
      LocationId: 1,
      SessionTypeId: 9,
      StartDateTime: '2026-03-06T09:00:00',
      Notes: 'First session',
      SendEmail: true,
    });
  });

  itE2E('a client that still sends the removed executePayment gets no error, and Mindbody never sees it', async () => {
    const calls = [
      {
        name: 'addAppointment',
        path: '/public/v6/appointment/addappointment',
        args: { clientId: STUB_FIXTURES.clientId, staffId: 42, locationId: 1, sessionTypeId: 9, startDateTime: '2026-03-06T09:00:00' },
      },
      {
        name: 'updateAppointment',
        path: '/public/v6/appointment/updateappointment',
        args: { clientId: CANCELLATION_FIXTURES.clientId, appointmentId: CANCELLATION_FIXTURES.futureBookedA, notes: 'n' },
      },
    ];
    for (const { name, path, args } of calls) {
      stub.resetLog();
      const result = await client.callTool({ name, arguments: { ...args, executePayment: true } });
      expect(result.isError, name).toBeFalsy();
      expect(resultJson(result).success, name).toBe(true);
      const posts = stub.requestsTo(path, 'POST');
      expect(posts, name).toHaveLength(1);
      expect(JSON.stringify(posts[0].body), name).not.toMatch(/executePayment/i);
    }
  });

  itE2E('B152: addAppointment reports success and asks for a lookup when Mindbody sends no appointment details', async () => {
    stub.resetLog();
    stub.setFault('POST', '/public/v6/appointment/addappointment', { status: 200, body: {} });
    try {
      const result = await client.callTool({
        name: 'addAppointment',
        arguments: {
          clientId: STUB_FIXTURES.clientId,
          staffId: 42,
          locationId: 1,
          sessionTypeId: 9,
          startDateTime: '2026-03-06T09:00:00',
        },
      });
      expect(resultJson(result)).toEqual({
        success: true,
        message:
          'Mindbody accepted the booking request but sent no appointment details. ' +
          'Do not repeat the booking yet: that could book the client twice. ' +
          'First look the appointment up with getStaffAppointments, using the clientId and the booking date as startDate and endDate.',
      });
      expect(stub.requestsTo('/public/v6/appointment/addappointment', 'POST')).toHaveLength(1);
    } finally {
      stub.clearFaults();
    }
  });

  itE2E('addAppointment sends Test and returns no appointment on a dry run', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'addAppointment',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        staffId: 42,
        locationId: 1,
        sessionTypeId: 9,
        startDateTime: '2026-03-06T09:00:00',
        test: true,
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload).toMatchObject({ success: true, dryRun: true });
    expect(payload.appointment).toBeUndefined();
    expect(payload.message).toContain('saved nothing');

    const [post] = stub.requestsTo('/public/v6/appointment/addappointment', 'POST');
    expect(post.body.Test).toBe(true);
  });

  itE2E('updateAppointment moves the appointment and reports the new status', async () => {
    stub.resetLog();
    const appointmentId = CANCELLATION_FIXTURES.futureBookedA;

    const result = await client.callTool({
      name: 'updateAppointment',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        appointmentId,
        staffId: 42,
        startDateTime: '2026-03-07T14:00:00',
        notes: 'Moved to afternoon',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.rejected).toEqual([]);
    expect(payload.message).toBe('Appointment updated successfully');
    expect(payload.appointment).toMatchObject({
      id: appointmentId,
      startDateTime: '2026-03-07T14:00:00',
      staffName: 'Ada Lovelace',
    });

    const lookups = stub.requestsTo(STAFF_APPOINTMENTS_PATH, 'GET');
    expect(lookups, 'the ownership lookup runs before the write, scoped to this client').toHaveLength(1);
    expect(lookups[0].query.ClientId).toBe(CANCELLATION_FIXTURES.clientId);

    const [post] = stub.requestsTo('/public/v6/appointment/updateappointment', 'POST');
    expect(post.body).toEqual({
      AppointmentId: appointmentId,
      StaffId: 42,
      StartDateTime: '2026-03-07T14:00:00',
      Notes: 'Moved to afternoon',
    });
  });

  itE2E('B152: updateAppointment reports success and asks for a lookup when Mindbody sends no appointment details', async () => {
    stub.resetLog();
    stub.setFault('POST', UPDATE_APPOINTMENT_PATH, { status: 200, body: {} });
    try {
      const result = await client.callTool({
        name: 'updateAppointment',
        arguments: {
          clientId: CANCELLATION_FIXTURES.clientId,
          appointmentId: CANCELLATION_FIXTURES.futureBookedA,
          notes: 'Moved to afternoon',
        },
      });
      expect(resultJson(result)).toEqual({
        success: true,
        rejected: [],
        message:
          'Mindbody accepted the update request but sent no appointment details. ' +
          'Do not repeat the update yet: it may already be applied. ' +
          'First look the appointment up with getStaffAppointments, using the clientId, the appointmentId in appointmentIds, ' +
          'and a startDate and endDate that cover its date before and after the update.',
      });
      expect(stub.requestsTo(UPDATE_APPOINTMENT_PATH, 'POST')).toHaveLength(1);
    } finally {
      stub.clearFaults();
    }
  });

  itE2E("updateAppointment refuses another client's appointment and makes no write", async () => {
    stub.resetLog();
    const appointmentId = CANCELLATION_FIXTURES.otherClientFutureBooked;

    const result = await client.callTool({
      name: 'updateAppointment',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        appointmentId,
        notes: 'Overwritten',
        execute: 'complete',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.rejected).toEqual([{ id: appointmentId, reason: 'not found for this client' }]);
    expect(JSON.stringify(payload), "the other client's id is not disclosed").not.toContain(CANCELLATION_FIXTURES.otherClientId);
    expect(stub.requestsTo(UPDATE_APPOINTMENT_PATH, 'POST')).toHaveLength(0);
  });

  itE2E('updateAppointment with execute arrive sends Execute and reports Arrived', async () => {
    stub.resetLog();
    const appointmentId = CANCELLATION_FIXTURES.futureBookedC;

    const result = await client.callTool({
      name: 'updateAppointment',
      arguments: { clientId: CANCELLATION_FIXTURES.clientId, appointmentId, execute: 'arrive' },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.appointment.id).toBe(appointmentId);
    expect(payload.appointment.status).toBe('Arrived');

    const posts = stub.requestsTo(UPDATE_APPOINTMENT_PATH, 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ AppointmentId: appointmentId, Execute: 'arrive' });
  });

  itE2E('updateAppointment refuses execute cancel and makes no API call', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'updateAppointment',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        appointmentId: CANCELLATION_FIXTURES.futureBookedA,
        execute: 'cancel',
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain('cancelAppointments');
    expect(apiRequestsOf(stub)).toHaveLength(0);
  });

  itE2E('cancelAppointments verifies, then cancels each appointment in turn', async () => {
    stub.resetLog();
    const ids = [CANCELLATION_FIXTURES.futureBookedA, CANCELLATION_FIXTURES.futureBookedB];

    const result = await client.callTool({
      name: 'cancelAppointments',
      arguments: { clientId: CANCELLATION_FIXTURES.clientId, appointmentIds: ids },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.rejected).toEqual([]);
    expect(payload.cancelled).toEqual(
      ids.map((id) => ({
        id,
        status: 'Cancelled',
        startDateTime: cancellationFixture(id).StartDateTime,
      }))
    );

    const lookups = stub.requestsTo(STAFF_APPOINTMENTS_PATH, 'GET');
    expect(lookups, 'the lookup is scoped to the one client and the requested ids').toHaveLength(1);
    expect(lookups[0].query.ClientId).toBe(CANCELLATION_FIXTURES.clientId);
    expect(lookups[0].queryAll['AppointmentIds[]']).toEqual(ids.map(String));
    expect(lookups[0].query.StaffIds).toBeUndefined();

    const posts = stub.requestsTo(UPDATE_APPOINTMENT_PATH, 'POST');
    expect(posts.map((post) => post.body)).toEqual(
      ids.map((id) => ({ AppointmentId: id, Execute: 'cancel', SendEmail: false }))
    );

    const session = stub.sessionRequests;
    const firstSiteFetch = session.findIndex(
      (request) => request.method === 'GET' && request.path === SITE_SITES_PATH
    );
    const firstCancelWrite = session.findIndex(
      (request) =>
        request.method === 'POST' &&
        request.path === UPDATE_APPOINTMENT_PATH &&
        ['cancel', 'latecancel'].includes(String((request.body as any)?.Execute))
    );
    expect(firstSiteFetch).toBeGreaterThanOrEqual(0);
    expect(firstCancelWrite).toBeGreaterThan(firstSiteFetch);
    expect(lookups[0].query.StartDate, "the lookup window starts on the site's date, not the host's").toBe(
      siteDateString(new Date(), STUB_FIXTURES.siteTimeZone)
    );
  });

  itE2E('cancelAppointments sends Test with Execute: cancel and reports no cancellations', async () => {
    stub.resetLog();
    const id = CANCELLATION_FIXTURES.futureBookedA;

    const result = await client.callTool({
      name: 'cancelAppointments',
      arguments: { clientId: CANCELLATION_FIXTURES.clientId, appointmentIds: [id], test: true },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload).toMatchObject({ success: true, dryRun: true, cancelled: [], rejected: [] });
    expect(payload.message).toContain('saved nothing');

    const posts = stub.requestsTo(UPDATE_APPOINTMENT_PATH, 'POST');
    expect(posts.map((post) => post.body)).toEqual([
      { AppointmentId: id, Execute: 'cancel', SendEmail: false, Test: true },
    ]);
  });

  itE2E('cancelAppointments rejects a cross-client id and cancels nothing', async () => {
    stub.resetLog();
    const foreign = CANCELLATION_FIXTURES.otherClientFutureBooked;

    const result = await client.callTool({
      name: 'cancelAppointments',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        appointmentIds: [CANCELLATION_FIXTURES.futureBookedA, foreign],
      },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.cancelled).toEqual([]);
    expect(payload.rejected).toEqual([{ id: foreign, reason: 'not found for this client' }]);
    expect(resultText(result), 'the owning client is not disclosed').not.toContain(CANCELLATION_FIXTURES.otherClientId);
    expect(stub.countTo(UPDATE_APPOINTMENT_PATH, 'POST')).toBe(0);
  });

  itE2E('cancelAppointments rejects past and already-cancelled appointments with no writes', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'cancelAppointments',
      arguments: {
        clientId: CANCELLATION_FIXTURES.clientId,
        appointmentIds: [CANCELLATION_FIXTURES.past, CANCELLATION_FIXTURES.futureCancelled],
      },
    });
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.rejected).toEqual([
      { id: CANCELLATION_FIXTURES.past, reason: 'not found for this client' },
      {
        id: CANCELLATION_FIXTURES.futureCancelled,
        reason: 'appointment status is Cancelled, which cannot be cancelled',
      },
    ]);
    expect(stub.countTo(UPDATE_APPOINTMENT_PATH, 'POST')).toBe(0);
  });

  itE2E('cancelAppointments rejects more than three ids before any request', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'cancelAppointments',
      arguments: { clientId: CANCELLATION_FIXTURES.clientId, appointmentIds: [9001, 9002, 9003, 9004] },
    });
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.rejected).toHaveLength(1);
    expect(payload.rejected[0].id).toBe(-1);
    expect(apiRequestsOf(stub)).toHaveLength(0);
  });
});

describe('pagination — multi-page walks through the real server', () => {
  itE2E('getClasses walks /class/classes across every capped page and returns the full set', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClasses',
      arguments: { startDate: '2026-03-09', endDate: '2026-03-15' },
    });
    expect(result.isError).toBeFalsy();

    expect(STUB_CLASSES).toHaveLength(7);
    expect(STUB_PAGE_CAPS.classes).toBe(3);
    const requests = stub.requestsTo(CLASSES_PATH, 'GET');
    expect(requests.map((request) => request.query.Offset)).toEqual(['0', '3', '6']);
    expect(requests.map((request) => request.query.Limit)).toEqual(['200', '200', '200']);
    for (const request of requests) {
      expect(request.query.StartDateTime).toBe('2026-03-09T00:00:00');
      expect(request.query.EndDateTime).toBe('2026-03-15T23:59:59');
    }

    const payload = resultJson(result);
    expect(payload.classes.map((cls: any) => cls.id)).toEqual([101, 102, 103, 104, 105, 106, 107]);
    expect(payload.classes[3]).toMatchObject({
      id: 104,
      name: 'Vinyasa Flow',
      instructor: 'Charles Babbage',
      startTime: '2026-03-12T09:00:00',
      location: 'E2E Main Studio',
      spotsAvailable: 12,
      totalSpots: 20,
    });
    expect(payload.summary.totalClasses).toBe(7);
    expect(payload.summary.byInstructor).toEqual({ 'Ada Lovelace': 6, 'Charles Babbage': 1 });
    expect(payload.summary.totalAvailableSpots, 'only right if all three pages were read').toBe(84);
  });

  itE2E('getTeacherSchedule finds a teacher on staff page two and reads every page of her classes', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getTeacherSchedule',
      arguments: { teacherName: 'Ada Lovelace', startDate: '2026-03-09', endDate: '2026-03-15' },
    });
    expect(result.isError).toBeFalsy();

    const staffRequests = stub.requestsTo(STAFF_PATH, 'GET');
    expect(staffRequests.map((request) => request.query.Offset), 'Ada is on staff page two').toEqual(['0', '1']);
    expect(staffRequests.map((request) => request.query.Limit)).toEqual(['200', '200']);

    const classRequests = stub.requestsTo(CLASSES_PATH, 'GET');
    expect(classRequests.map((request) => request.query.Offset), "Ada's six classes span two capped pages").toEqual(['0', '3']);
    for (const request of classRequests) {
      expect(request.queryAll['StaffIds[]']).toEqual(['42']);
    }

    const payload = resultJson(result);
    expect(payload.teacher).toEqual({ id: 42, name: 'Ada Lovelace', email: 'ada@example.invalid' });
    expect(payload.totalClasses).toBe(6);
    expect(payload.classes.map((cls: any) => cls.id)).toEqual([101, 102, 103, 105, 106, 107]);
    expect(payload.classes[0]).toMatchObject({ duration: 60, location: 'E2E Main Studio' });
  });

  itE2E('getClassDescriptions reads /class/classdescriptions through the pager', async () => {
    stub.resetLog();

    const result = await client.callTool({ name: 'getClassDescriptions', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({
      classTypes: [
        { id: 10, name: 'Vinyasa Flow', description: 'A dynamic class', imageUrl: 'https://example.invalid/v.png', prerequisites: 'None', level: 'All Levels' },
        { id: 11, name: 'Power Reformer', description: 'Reformer strength', prerequisites: 'Intro to Reformer', level: 'Intermediate' },
      ],
      totalTypes: 2,
    });

    const requests = stub.requestsTo('/public/v6/class/classdescriptions', 'GET');
    expect(requests).toHaveLength(1);
    expect(requests[0].query.Limit).toBe('200');
    expect(requests[0].query.Offset).toBe('0');
  });

  itE2E('getWaitlistEntries reads /class/waitlistentries through the pager', async () => {
    stub.resetLog();

    const result = await client.callTool({ name: 'getWaitlistEntries', arguments: { classIds: [101] } });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.totalEntries).toBe(1);
    expect(payload.entries[0]).toMatchObject({ classId: 101, classDate: '2026-03-09T00:00:00' });

    const [request] = stub.requestsTo('/public/v6/class/waitlistentries', 'GET');
    expect(request.queryAll['ClassIds[]']).toEqual(['101']);
    expect(request.query.Limit).toBe('200');
    expect(request.query.Offset).toBe('0');
  });

  itE2E('getClassSchedules reads /class/classschedules through the pager', async () => {
    stub.resetLog();

    const result = await client.callTool({ name: 'getClassSchedules', arguments: { locationIds: [1] } });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.totalSchedules).toBe(1);
    expect(payload.schedules[0]).toMatchObject({
      id: 301,
      className: 'Vinyasa Flow',
      instructor: 'Ada Lovelace',
      location: 'E2E Main Studio',
      startTime: '09:00:00',
      endTime: '10:00:00',
      startDate: '2026-01-05',
      endDate: '2026-12-28',
    });

    const [request] = stub.requestsTo('/public/v6/class/classschedules', 'GET');
    expect(request.queryAll['LocationIds[]']).toEqual(['1']);
    expect(request.query.Limit).toBe('200');
    expect(request.query.Offset).toBe('0');
  });

  itE2E('getClassSchedules forwards sessionTypeIds as SessionTypeIds (#146)', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClassSchedules',
      arguments: { sessionTypeIds: [9] },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result).totalSchedules).toBe(1);

    const [request] = stub.requestsTo('/public/v6/class/classschedules', 'GET');
    expect(request.queryAll['SessionTypeIds[]']).toEqual(['9']);
  });

  itE2E('getClassSchedules ignores the legacy classDescriptionIds argument (#146)', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClassSchedules',
      arguments: { classDescriptionIds: [10] },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result).totalSchedules).toBe(1);

    const [request] = stub.requestsTo('/public/v6/class/classschedules', 'GET');
    expect(request.queryAll['SessionTypeIds[]']).toBeUndefined();
  });

  itE2E('getLocations and getPrograms read the site catalogue through the pager', async () => {
    stub.resetLog();

    const locations = resultJson(await client.callTool({ name: 'getLocations', arguments: {} }));
    expect(locations.totalLocations, 'main studio and annex, both needed to name visit locations').toBe(2);
    expect(locations.locations[0]).toMatchObject({
      id: 1,
      name: 'E2E Main Studio',
      hasClasses: true,
      address: '1 Loopback Lane',
      city: 'Localhost',
      state: 'CA',
      postalCode: '90000',
      phone: '555-0100',
    });

    const programs = resultJson(await client.callTool({ name: 'getPrograms', arguments: { scheduleType: 'Class' } }));
    expect(programs).toEqual({
      programs: [{ id: 3, name: 'Yoga', scheduleType: 'Class', cancelOffset: 12, contentFormats: ['InPerson'] }],
      totalPrograms: 1,
    });

    for (const path of ['/public/v6/site/locations', '/public/v6/site/programs']) {
      const [request] = stub.requestsTo(path, 'GET');
      expect(request.query.Limit).toBe('200');
      expect(request.query.Offset).toBe('0');
    }
    expect(stub.requestsTo('/public/v6/site/programs', 'GET')[0].query.ScheduleType).toBe('Class');
  });

  itE2E('getClientMemberships reads /client/activeclientmemberships through the pager', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientMemberships',
      arguments: { clientId: STUB_FIXTURES.clientId },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.totalMemberships).toBe(1);
    expect(payload.memberships[0]).toMatchObject({
      id: 6601,
      name: 'Gold Membership',
      remainingClasses: 8,
      activeDate: '2026-03-01T00:00:00',
      expirationDate: '2026-09-01T00:00:00',
      siteId: -99,
    });

    const [request] = stub.requestsTo('/public/v6/client/activeclientmemberships', 'GET');
    expect(request.query.ClientId).toBe(STUB_FIXTURES.clientId);
    expect(request.query.Limit).toBe('200');
    expect(request.query.Offset).toBe('0');
  });

  itE2E('getClientCompleteInfo reads the whole wallet from one /client/clientcompleteinfo request', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientCompleteInfo',
      arguments: { clientId: STUB_FIXTURES.clientId },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.client).toMatchObject({ id: STUB_FIXTURES.clientId, accountBalance: -42.5 });
    expect(payload.services[0]).toMatchObject({ name: '10 Class Pack', remaining: 6, programName: 'Yoga' });
    expect(payload.memberships[0]).toMatchObject({ id: 6601, remainingClasses: 8 });
    expect(payload.contracts).toEqual([]);
    expect(payload.arrivals[0].locations[0]).toEqual({ id: 1, name: 'E2E Main Studio' });

    const requests = stub.requestsTo('/public/v6/client/clientcompleteinfo', 'GET');
    expect(requests).toHaveLength(1);
    expect(Object.keys(requests[0].query), 'only ClientId is sent').toEqual(['ClientId']);
    expect(requests[0].query.ClientId).toBe(STUB_FIXTURES.clientId);
  });

  itE2E('getClientCompleteInfo narrows the response to the requested collections and maps the nulls the API really returns (F-3)', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientCompleteInfo',
      arguments: { clientId: STUB_FIXTURES.clientId, requiredClientData: ['Memberships'] },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.services).toEqual([]);
    expect(payload.contracts).toEqual([]);
    expect(payload.arrivals).toEqual([]);
    expect(payload.memberships[0]).toMatchObject({ id: 6601, remainingClasses: 8 });

    const requests = stub.requestsTo('/public/v6/client/clientcompleteinfo', 'GET');
    expect(requests[0].queryAll['RequiredClientData[]']).toEqual(['Memberships']);
  });

  itE2E('getClientCompleteInfo showActiveOnly keeps only the services that can pay now', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientCompleteInfo',
      arguments: { clientId: STUB_FIXTURES.clientId, showActiveOnly: true },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.services.map((s: { name: string }) => s.name), 'Depleted Pack is unexpired but not Current').toEqual(['10 Class Pack']);
    expect(payload.memberships[0]).toMatchObject({ id: 6601 });

    const requests = stub.requestsTo('/public/v6/client/clientcompleteinfo', 'GET');
    expect(requests[0].query.ShowActiveOnly).toBe('true');
  });

  itE2E('getClientCompleteInfo startDate recovers expired purchase history the default window drops', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientCompleteInfo',
      arguments: { clientId: STUB_FIXTURES.clientId, startDate: '2000-01-01' },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.services.map((s: { name: string }) => s.name), 'Expired Pack returns: StartDate filters by expiration date (F-3)').toEqual([
      '10 Class Pack',
      'Depleted Pack',
      'Expired Pack',
    ]);

    const requests = stub.requestsTo('/public/v6/client/clientcompleteinfo', 'GET');
    expect(requests[0].query.StartDate).toBe('2000-01-01');
  });

  itE2E('getClientCompleteInfo rejects a requiredClientData value the API would ignore silently', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getClientCompleteInfo',
      arguments: { clientId: STUB_FIXTURES.clientId, requiredClientData: ['ClientServices'] },
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(/requiredClientData accepts only/);
    expect(stub.requestsTo('/public/v6/client/clientcompleteinfo', 'GET'), 'refused before any request').toHaveLength(0);
  });

  itE2E('getClientEnrollments resolves schedule visits to classes and keeps only Enrollment-program sessions', async () => {
    stub.resetLog();

    const today = siteDateString(new Date(), STUB_FIXTURES.siteTimeZone);
    const end = addDays(today, 30);
    const result = await client.callTool({
      name: 'getClientEnrollments',
      arguments: { clientId: STUB_FIXTURES.clientId, startDate: today, endDate: end },
    });
    expect(result.isError).toBeFalsy();

    const sessionAt = (index: number) => ENROLLMENT_FIXTURES.sessions[index].StartDateTime;
    expect(resultJson(result), 'booked +3, +10, +17 and +17 late-cancelled, waitlisted +24; no past, appointment or drop-in rows').toEqual({
      enrollments: [
        {
          classScheduleId: ENROLLMENT_FIXTURES.classScheduleId,
          name: 'Six Week Boot Camp',
          programId: 10,
          programName: 'Boot Camp',
          staffId: 42,
          staffName: 'Ada Lovelace',
          locationId: 1,
          locationName: 'E2E Main Studio',
          sessions: [
            { visitId: ENROLLMENT_FIXTURES.futureVisitA, classId: 25202, startDateTime: sessionAt(1), endDateTime: ENROLLMENT_FIXTURES.sessions[1].EndDateTime, signedIn: false, lateCancelled: false, missed: false, makeUp: false, isWaitlisted: false },
            { visitId: ENROLLMENT_FIXTURES.futureVisitB, classId: 25203, startDateTime: sessionAt(2), endDateTime: ENROLLMENT_FIXTURES.sessions[2].EndDateTime, signedIn: false, lateCancelled: false, missed: false, makeUp: false, isWaitlisted: false },
            { visitId: ENROLLMENT_FIXTURES.futureVisitC, classId: 25204, startDateTime: sessionAt(3), endDateTime: ENROLLMENT_FIXTURES.sessions[3].EndDateTime, signedIn: false, lateCancelled: false, missed: false, makeUp: false, isWaitlisted: false },
            { visitId: ENROLLMENT_FIXTURES.lateCancelledVisit, classId: 25204, startDateTime: sessionAt(3), endDateTime: ENROLLMENT_FIXTURES.sessions[3].EndDateTime, signedIn: false, lateCancelled: true, missed: false, makeUp: false, isWaitlisted: false },
            { visitId: ENROLLMENT_FIXTURES.waitlistedVisit, classId: 25205, startDateTime: sessionAt(4), endDateTime: ENROLLMENT_FIXTURES.sessions[4].EndDateTime, signedIn: false, lateCancelled: false, missed: false, makeUp: false, isWaitlisted: true, waitlistEntryId: 5601 },
          ],
          totals: { sessions: 5, attended: 0, missed: 0, lateCancelled: 1, waitlisted: 1 },
        },
      ],
      totalEnrollments: 1,
      totalSessions: 5,
    });

    expect(stub.countTo('/public/v6/client/clientenrollments')).toBe(0);
    const [schedule] = stub.requestsTo(CLIENT_SCHEDULE_PATH, 'GET');
    expect(schedule.query).toMatchObject({
      ClientId: STUB_FIXTURES.clientId,
      StartDate: today,
      EndDate: end,
      IncludeWaitlistEntries: 'true',
      Limit: '200',
      Offset: '0',
    });
    const [classes] = stub.requestsTo('/public/v6/class/classes', 'GET');
    expect(classes.queryAll['ClassIds[]'].map(Number).sort((a: number, b: number) => a - b)).toEqual([101, 1101, 1102, 25202, 25203, 25204, 25205]);
    expect(classes.query).toMatchObject({ StartDateTime: `${today}T00:00:00`, EndDateTime: `${end}T23:59:59`, Limit: '200', Offset: '0' });
  });

  itE2E('getClientSchedule returns every booking in the window, flat, with its kind', async () => {
    stub.resetLog();

    const today = siteDateString(new Date(), STUB_FIXTURES.siteTimeZone);
    const end = addDays(today, 30);
    const result = await client.callTool({
      name: 'getClientSchedule',
      arguments: { clientId: STUB_FIXTURES.clientId, startDate: today, endDate: end },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    const kinds = Object.fromEntries(payload.bookings.map((b: any) => [b.visitId, b.kind]));
    expect(kinds).toMatchObject({
      [ENROLLMENT_FIXTURES.futureVisitA]: 'enrollment',
      [ENROLLMENT_FIXTURES.lateCancelledVisit]: 'enrollment',
      [ENROLLMENT_FIXTURES.waitlistedVisit]: 'waitlist',
      [ENROLLMENT_FIXTURES.dropInVisit]: 'class',
    });
    expect(payload.totalBookings).toBe(payload.bookings.length);

    const [schedule] = stub.requestsTo(CLIENT_SCHEDULE_PATH, 'GET');
    expect(schedule.query).toMatchObject({
      ClientId: STUB_FIXTURES.clientId,
      StartDate: today,
      EndDate: end,
      IncludeWaitlistEntries: 'true',
    });
    expect(stub.requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/usertoken/issue'))).toEqual([]);
  });
});

describe('domain — enrollments', () => {
  itE2E('getEnrollments maps GET /enrollment/enrollments ClassSchedule rows and sends only spec filters', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'getEnrollments',
      arguments: { programIds: [10], startDate: '2026-10-01', endDate: '2027-03-31' },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalEnrollments).toBe(1);
    expect(payload.enrollments[0]).toMatchObject({
      id: ENROLLMENT_FIXTURES.classScheduleId,
      name: 'Six Week Boot Camp',
      programId: 10,
      programName: 'Boot Camp',
      sessionTypeId: 208,
      staffId: 42,
      staffName: 'Ada Lovelace',
      locationId: 1,
      locationName: 'E2E Main Studio',
      days: ['Tuesday'],
      allowOpenEnrollment: true,
      allowDateForwardEnrollment: true,
      isAvailable: true,
      startDate: ENROLLMENT_FIXTURES.schedule.StartDate,
      endDate: ENROLLMENT_FIXTURES.schedule.EndDate,
    });
    expect(payload.enrollments[0]).not.toHaveProperty('maxCapacity');

    const [request] = stub.requestsTo('/public/v6/enrollment/enrollments', 'GET');
    expect(request.queryAll['ProgramIds[]']).toEqual(['10']);
    expect(request.query).toMatchObject({ StartDate: '2026-10-01', EndDate: '2027-03-31', Limit: '200', Offset: '0' });
    const sentNames = Object.keys(request.query);
    expect(sentNames).toContain('ProgramIds[]');
    expect(sentNames.filter((name) => /^(?:SemesterIds|CourseIds)/i.test(name))).toEqual([]);
  });

  itE2E('getEnrollments defaults to today through 365 days in the site zone', async () => {
    stub.resetLog();
    const result = await client.callTool({ name: 'getEnrollments', arguments: {} });
    expect(result.isError).toBeFalsy();
    const today = siteDateString(new Date(), STUB_FIXTURES.siteTimeZone);
    const [request] = stub.requestsTo('/public/v6/enrollment/enrollments', 'GET');
    expect(request.query).toMatchObject({ StartDate: today, EndDate: addDays(today, 365) });
  });

  itE2E('addClientToEnrollment posts the spec body (singular ClassScheduleId) and returns the sessions', async () => {
    stub.resetLog();
    const forward = ENROLLMENT_FIXTURES.sessions[2].StartDateTime;
    const result = await client.callTool({
      name: 'addClientToEnrollment',
      arguments: { clientId: CANCELLATION_FIXTURES.otherClientId, classScheduleId: ENROLLMENT_FIXTURES.classScheduleId, enrollDateForward: forward, test: true },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.success).toBe(true);
    expect(payload.classScheduleId).toBe(ENROLLMENT_FIXTURES.classScheduleId);
    expect(payload.name).toBe('Six Week Boot Camp');
    expect(payload.sessions.map((s: any) => s.classId)).toEqual([25203, 25204, 25205]);
    expect(payload.message).toContain('[test]');

    const [request] = stub.requestsTo('/public/v6/enrollment/addclienttoenrollment', 'POST');
    expect(request.body).toEqual({
      ClientId: CANCELLATION_FIXTURES.otherClientId,
      ClassScheduleId: ENROLLMENT_FIXTURES.classScheduleId,
      EnrollDateForward: forward,
      Waitlist: false,
      SendEmail: false,
      Test: true,
    });
    expect(request.body).not.toHaveProperty('ClassScheduleIds');
  });

  itE2E('addClientToEnrollment with enrollOpenDates books only the listed sessions', async () => {
    stub.resetLog();
    const dates = [ENROLLMENT_FIXTURES.sessions[1].StartDateTime, ENROLLMENT_FIXTURES.sessions[3].StartDateTime];
    const result = await client.callTool({
      name: 'addClientToEnrollment',
      arguments: { clientId: CANCELLATION_FIXTURES.otherClientId, classScheduleId: ENROLLMENT_FIXTURES.classScheduleId, enrollOpenDates: dates },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result).sessions.map((s: any) => s.startDateTime)).toEqual(dates);
    const [request] = stub.requestsTo('/public/v6/enrollment/addclienttoenrollment', 'POST');
    expect(request.body.EnrollOpen).toEqual(dates);
  });

  itE2E('addClientToEnrollment refuses to double-book a session the client already holds', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'addClientToEnrollment',
      arguments: { clientId: STUB_FIXTURES.clientId, classScheduleId: ENROLLMENT_FIXTURES.classScheduleId, enrollDateForward: ENROLLMENT_FIXTURES.sessions[2].StartDateTime },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.message, 'held seats from that date: B (+10) and C (+17); late-cancelled and waitlisted rows are not seats').toContain(`visit ids ${ENROLLMENT_FIXTURES.futureVisitB}, ${ENROLLMENT_FIXTURES.futureVisitC}`);
    expect(stub.countTo('/public/v6/enrollment/addclienttoenrollment')).toBe(0);
    const [lookup] = stub.requestsTo('/public/v6/enrollment/enrollments', 'GET');
    expect(lookup.queryAll['ClassScheduleIds[]']).toEqual([String(ENROLLMENT_FIXTURES.classScheduleId)]);
  });

  itE2E('addClientToEnrollment reports an unknown enrollment as success: false', async () => {
    const result = await client.callTool({
      name: 'addClientToEnrollment',
      arguments: { clientId: STUB_FIXTURES.clientId, classScheduleId: 999999 },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain('not found');
  });

  itE2E('cancelEnrollmentVisits cancels verified future sessions via POST /class/removeclientfromclass', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'cancelEnrollmentVisits',
      arguments: { clientId: STUB_FIXTURES.clientId, visitIds: [ENROLLMENT_FIXTURES.futureVisitA, ENROLLMENT_FIXTURES.futureVisitB] },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({
      success: true,
      cancelled: [
        { visitId: ENROLLMENT_FIXTURES.futureVisitA, classId: 25202, classScheduleId: ENROLLMENT_FIXTURES.classScheduleId, startDateTime: ENROLLMENT_FIXTURES.sessions[1].StartDateTime },
        { visitId: ENROLLMENT_FIXTURES.futureVisitB, classId: 25203, classScheduleId: ENROLLMENT_FIXTURES.classScheduleId, startDateTime: ENROLLMENT_FIXTURES.sessions[2].StartDateTime },
      ],
      rejected: [],
      message: 'Cancelled 2 enrollment session(s).',
    });

    const today = siteDateString(new Date(), STUB_FIXTURES.siteTimeZone);
    const [schedule] = stub.requestsTo(CLIENT_SCHEDULE_PATH, 'GET');
    expect(schedule.query).toMatchObject({ ClientId: STUB_FIXTURES.clientId, StartDate: today, EndDate: addDays(today, 730), IncludeWaitlistEntries: 'true' });
    const [classes] = stub.requestsTo('/public/v6/class/classes', 'GET');
    expect(classes.queryAll['ClassIds[]'].map(Number).sort()).toEqual([25202, 25203]);

    const writes = stub.requestsTo('/public/v6/class/removeclientfromclass', 'POST');
    expect(writes.map((w) => w.body)).toEqual([
      { ClientId: STUB_FIXTURES.clientId, ClassId: 25202, VisitId: ENROLLMENT_FIXTURES.futureVisitA, LateCancel: false, SendEmail: false, Test: false },
      { ClientId: STUB_FIXTURES.clientId, ClassId: 25203, VisitId: ENROLLMENT_FIXTURES.futureVisitB, LateCancel: false, SendEmail: false, Test: false },
    ]);
    expect(stub.countTo('/public/v6/client/updateclientvisit')).toBe(0);
  });

  itE2E('removeClientFromClass refuses lateCancel with no late-cancel window configured, with no API traffic', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'removeClientFromClass',
      arguments: { clientId: STUB_FIXTURES.clientId, classId: 101, lateCancel: true },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain('MINDBODY_LATE_CANCEL_WINDOW_HOURS');
    expect(stub.countTo('/public/v6/class/removeclientfromclass')).toBe(0);
    expect(stub.requestsTo('/public/v6/class/classes', 'GET')).toHaveLength(0);
  });

  itE2E('removeClientFromClass passes sendEmail through as SendEmail, documented as default false', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'removeClientFromClass');
    const sendEmail = (tool?.inputSchema.properties as Record<string, { type: string; description: string }>)?.sendEmail;
    expect(sendEmail?.type).toBe('boolean');
    expect(sendEmail?.description).toContain('default false');

    stub.resetLog();
    const classId = LATE_CANCEL_FIXTURES.outsideWindowClassId;
    const result = await client.callTool({
      name: 'removeClientFromClass',
      arguments: { clientId: STUB_FIXTURES.clientId, classId, sendEmail: true },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result).success).toBe(true);
    expect(stub.requestsTo('/public/v6/class/removeclientfromclass', 'POST').map((write) => write.body)).toEqual([
      { ClientId: STUB_FIXTURES.clientId, ClassId: classId, LateCancel: false, SendEmail: true },
    ]);
    const [lookup] = stub.requestsTo(CLASSES_PATH, 'GET');
    expect(lookup.queryAll['ClassIds[]'].map(Number)).toEqual([classId]);
    const day = LATE_CANCEL_FIXTURES.classes[1].StartDateTime.slice(0, 10);
    const [schedule] = stub.requestsTo(CLIENT_SCHEDULE_PATH, 'GET');
    expect(schedule.query).toMatchObject({ ClientId: STUB_FIXTURES.clientId, StartDate: day, EndDate: day });
  });

  itE2E('removeClientFromClass refuses a normal cancel of a class that has already started, with no POST', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'removeClientFromClass',
      arguments: { clientId: STUB_FIXTURES.clientId, classId: 101 },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain('has already started');
    expect(stub.countTo('/public/v6/class/removeclientfromclass')).toBe(0);
  });

  itE2E('removeClientFromClass bounds lateCancel to a configured 24-hour window', async () => {
    const scoped = await startScopedServer(
      buildStubEnv({ apiUrl: stub.apiUrl, scratchDir, lateCancelWindowHours: 24 }),
      scratchDir
    );
    try {
      stub.resetLog();
      const inside = await scoped.client.callTool({
        name: 'removeClientFromClass',
        arguments: {
          clientId: STUB_FIXTURES.clientId,
          classId: LATE_CANCEL_FIXTURES.insideWindowClassId,
          lateCancel: true,
        },
      });
      expect(inside.isError).toBeFalsy();
      expect(resultJson(inside)).toEqual({ success: true, message: 'Successfully cancelled class booking' });

      const [lookup] = stub.requestsTo(CLASSES_PATH, 'GET');
      expect(lookup.queryAll['ClassIds[]'].map(Number)).toEqual([LATE_CANCEL_FIXTURES.insideWindowClassId]);
      expect(stub.requestsTo('/public/v6/class/removeclientfromclass', 'POST').map((write) => write.body)).toEqual([
        {
          ClientId: STUB_FIXTURES.clientId,
          ClassId: LATE_CANCEL_FIXTURES.insideWindowClassId,
          LateCancel: true,
          SendEmail: false,
        },
      ]);

      stub.resetLog();
      const outside = await scoped.client.callTool({
        name: 'removeClientFromClass',
        arguments: {
          clientId: STUB_FIXTURES.clientId,
          classId: LATE_CANCEL_FIXTURES.outsideWindowClassId,
          lateCancel: true,
        },
      });
      expect(outside.isError).toBeFalsy();
      const refusal = resultJson(outside);
      expect(refusal.success).toBe(false);
      expect(refusal.message).toContain("outside the site's late-cancel window");
      expect(stub.countTo(CLASSES_PATH)).toBe(1);
      expect(stub.requestsTo('/public/v6/class/removeclientfromclass', 'POST')).toEqual([]);
    } finally {
      await scoped.stop();
    }
  });

  itE2E('cancelEnrollmentVisits is all-or-nothing: one bad visit and nothing is written', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'cancelEnrollmentVisits',
      arguments: {
        clientId: STUB_FIXTURES.clientId,
        visitIds: [ENROLLMENT_FIXTURES.futureVisitA, ENROLLMENT_FIXTURES.pastVisit, ENROLLMENT_FIXTURES.dropInVisit],
      },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.cancelled).toEqual([]);
    expect(payload.rejected).toEqual([
      { visitId: ENROLLMENT_FIXTURES.pastVisit, reason: 'not found for this client' },
      { visitId: ENROLLMENT_FIXTURES.dropInVisit, reason: 'visit is a drop-in class, not an enrollment session; use removeClientFromClass' },
    ]);
    expect(stub.countTo('/public/v6/class/removeclientfromclass')).toBe(0);
  });

  itE2E('cancelEnrollmentVisits rejects a waitlist entry, a late-cancelled visit and another client\'s visit', async () => {
    stub.resetLog();
    const mine = await client.callTool({
      name: 'cancelEnrollmentVisits',
      arguments: { clientId: STUB_FIXTURES.clientId, visitIds: [ENROLLMENT_FIXTURES.waitlistedVisit, ENROLLMENT_FIXTURES.lateCancelledVisit] },
    });
    expect(resultJson(mine).rejected.map((r: any) => r.visitId)).toEqual([ENROLLMENT_FIXTURES.waitlistedVisit, ENROLLMENT_FIXTURES.lateCancelledVisit]);

    const theirs = await client.callTool({
      name: 'cancelEnrollmentVisits',
      arguments: { clientId: CANCELLATION_FIXTURES.otherClientId, visitIds: [ENROLLMENT_FIXTURES.futureVisitA] },
    });
    expect(resultJson(theirs).rejected).toEqual([{ visitId: ENROLLMENT_FIXTURES.futureVisitA, reason: 'not found for this client' }]);
    expect(stub.countTo('/public/v6/class/removeclientfromclass')).toBe(0);
  });

  itE2E('cancelEnrollmentVisits refuses more than three ids before any request', async () => {
    stub.resetLog();
    const result = await client.callTool({
      name: 'cancelEnrollmentVisits',
      arguments: { clientId: STUB_FIXTURES.clientId, visitIds: [100002, 100003, 100004, 100005] },
    });
    expect(result.isError).toBeFalsy();
    const payload = resultJson(result);
    expect(payload.success).toBe(false);
    expect(payload.rejected[0].reason).toContain('at most 3');
    expect(stub.requests.filter((r) => !r.path.endsWith('/usertoken/issue'))).toHaveLength(0);
  });
});

describe('domain — site', () => {
  itE2E('getSites maps the site record, including its IANA TimeZone', async () => {
    const result = await client.callTool({ name: 'getSites', arguments: {} });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.site).toEqual({
      id: -99,
      name: 'E2E Stub Studio',
      description: 'Stub site for end-to-end tests',
      logoUrl: 'https://example.invalid/logo.png',
      pageColor1: '#000000',
      pageColor2: '#111111',
      pageColor3: '#222222',
      pageColor4: '#333333',
      acceptsVisa: true,
      acceptsMasterCard: true,
      acceptsDiscover: false,
      acceptsAmex: true,
      contactEmail: 'studio@example.invalid',
      taxInclusivePrices: false,
      currency: 'USD',
      countryCode: 'US',
      timeZone: 'America/Los_Angeles',
      totalLocations: 2,
    });
  });
});

describe('domain — service definitions', () => {
  itE2E('getServices maps the catalogue record the cart and contract writes buy', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getServices',
      arguments: { sessionTypeIds: [9], locationId: 1 },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalServices).toBe(1);
    expect(payload.services[0]).toEqual({
      id: 501,
      name: '10 Class Pack',
      price: 220,
      onlinePrice: 199,
      taxIncludedAmount: 25,
      taxRate: 0.07,
      programId: 3,
      count: 10,
      expirationUnit: 'Months',
      expirationLength: 6,
      membershipId: 77,
      priority: 'High',
    });

    const [request] = stub.requestsTo('/public/v6/sale/services', 'GET');
    expect(request.query['SessionTypeIds[]']).toBe('9');
    expect(request.query.LocationId).toBe('1');
    expect(request.query.HideRelatedPrograms, "the tool's HideRelatedPrograms default false reaches the wire").toBe('false');
    expect(request.query.Limit).toBe('200');
  });

  itE2E('getSessionTypes maps DefaultTimeLength onto defaultDuration', async () => {
    stub.resetLog();

    const result = await client.callTool({
      name: 'getSessionTypes',
      arguments: { programIds: [3] },
    });
    expect(result.isError).toBeFalsy();

    const payload = resultJson(result);
    expect(payload.totalSessionTypes).toBe(1);
    expect(payload.sessionTypes[0], 'DefaultTimeLength becomes defaultDuration; there is no DefaultTimeLengthType (C-29)').toEqual({
      id: 9,
      name: 'Personal Training',
      defaultDuration: 60,
      staffTimeLength: 60,
      resourceRequired: false,
      numDeducted: 1,
      programId: 3,
      category: 'Appointment',
      categoryId: 11,
      subcategory: 'One to One',
      subcategoryId: 12,
      type: 'Appointment',
    });

    const [request] = stub.requestsTo('/public/v6/site/sessiontypes', 'GET');
    expect(request.query['ProgramIds[]']).toBe('3');
    expect(request.query.OnlineOnly).toBe('false');
    expect(request.query.Limit).toBe('200');
  });
});

describe('tools/call — error handling', () => {
  itE2E('returns a proper MCP error result for an unknown tool name, without crashing', async () => {
    const result = await client.callTool({
      name: 'thisToolDoesNotExist',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('Unknown tool: thisToolDoesNotExist');

    const { tools } = await client.listTools();
    expect(tools, 'the connection survives an unknown tool').toHaveLength(EXPECTED_TOOL_NAMES.length);
  });

  itE2E('B114: names every object also inherits are unknown tools, not empty successes', async () => {
    for (const name of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError, name).toBe(true);
      expect(resultText(result)).toBe(`Unknown tool: ${name}`);
    }
  });

  itE2E('B112: answers a tool call that omits arguments exactly as one that sends an empty object', async () => {
    const omitted = await client.callTool({ name: 'getClients' });
    const empty = await client.callTool({ name: 'getClients', arguments: {} });
    expect(resultText(omitted)).not.toContain('undefined');
    expect(omitted.isError).toBeFalsy();
    expect(resultJson(omitted).totalClients).toBeGreaterThan(0);
    expect(resultJson(omitted)).toEqual(resultJson(empty));
  });

  itE2E('returns a clean error result when a required argument is missing', async () => {
    const result = await client.callTool({
      name: 'getClientVisits',
      arguments: {},
    });
    expect(result.isError).toBe(true);

    const text = resultText(result);
    expect(text).toContain('ClientId is required');
    expect(text).toContain('InvalidParameter');
  });

  itE2E('surfaces an upstream 4xx (not retried; 5xx backoff is in api-client-retry.test.ts) as an error result and keeps serving', async () => {
    stub.setFault('GET', CLIENTS_PATH, {
      status: 400,
      body: { Error: { Code: 'BadRequest', Message: 'stub rejected the request' } },
    });
    try {
      const result = await client.callTool({ name: 'getClients', arguments: {} });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('stub rejected the request');
      expect(resultText(result)).toContain('BadRequest');

      stub.clearFaults();
      const recovered = await client.callTool({
        name: 'getClients',
        arguments: { searchText: 'Hopper' },
      });
      expect(recovered.isError).toBeFalsy();
      expect(resultJson(recovered).totalClients).toBe(1);
    } finally {
      stub.clearFaults();
    }
  });

  itE2E('reports a write failure as success:false rather than an error result', async () => {
    stub.setFault('POST', '/public/v6/sale/purchasecontract', {
      status: 400,
      body: { Error: { Code: 'BadRequest', Message: 'contract not purchasable' } },
    });
    try {
      const result = await client.callTool({
        name: 'purchaseContract',
        arguments: {
          clientId: STUB_FIXTURES.clientId,
          contractId: 801,
          startDate: '2026-04-01',
        },
      });
      expect(result.isError).toBeFalsy();
      const payload = resultJson(result);
      expect(payload.success).toBe(false);
      expect(payload.message).toContain('contract not purchasable');
      expect(payload.message).toContain('BadRequest');
      expect(payload.clientContractId).toBeUndefined();
    } finally {
      stub.clearFaults();
    }
  });
});

const WRITE_TOOL_CALLS: Record<string, Record<string, unknown>> = {
  addClientToClass: { clientId: STUB_FIXTURES.clientId, classId: 1, test: true },
  removeClientFromClass: { clientId: STUB_FIXTURES.clientId, classId: 1 },
  substituteClassTeacher: { classId: 1, substituteTeacherId: 2 },
  addClient: { firstName: 'Read', lastName: 'Only' },
  updateClient: { clientId: STUB_FIXTURES.clientId, updates: { FirstName: 'Changed' } },
  addClientArrival: { clientId: STUB_FIXTURES.clientId, locationId: 1 },
  checkoutShoppingCart: {
    clientId: STUB_FIXTURES.clientId,
    items: [{ item: { type: 'Service', metadata: { id: 1 } }, quantity: 1 }],
    payments: [{ type: 'Comp', metadata: { amount: 0 } }],
    test: true,
  },
  purchaseContract: { clientId: STUB_FIXTURES.clientId, contractId: 801, startDate: '2026-04-01', useAccountCredit: true },
  addAppointment: {
    clientId: STUB_FIXTURES.clientId,
    staffId: 1,
    locationId: 1,
    sessionTypeId: 1,
    startDateTime: '2099-01-01T10:00:00',
    test: true,
  },
  updateAppointment: { clientId: STUB_FIXTURES.clientId, appointmentId: 1, notes: 'x', test: true },
  cancelAppointments: { clientId: STUB_FIXTURES.clientId, appointmentIds: [1], test: true },
  cancelClientBooking: { clientId: STUB_FIXTURES.clientId, appointmentId: 1 },
  addClientToEnrollment: { clientId: STUB_FIXTURES.clientId, classScheduleId: 1, test: true },
  cancelEnrollmentVisits: { clientId: STUB_FIXTURES.clientId, visitIds: [1] },
  setStylistTier: { staffId: 1, tier: 'senior' },
  setSessionTypeService: { sessionTypeId: 1, tier: 'senior', serviceId: 2 },
  addContactLog: { clientId: STUB_FIXTURES.clientId, contactMethod: 'Email', test: true },
  deleteContactLog: { clientId: STUB_FIXTURES.clientId, contactLogId: 1 },
};

function snapshotDir(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), 'base64')]));
}

describe('read-only mode', () => {
  itE2E('is on by default on the sandbox site: hides every write tool and lists exactly the annotated read tools', async () => {
    const unsetEnv = { ...childEnv };
    delete unsetEnv.MCP_READ_ONLY;
    expect(unsetEnv.MINDBODY_SITE_ID).toBe('-99');
    const scoped = await startScopedServer(unsetEnv, scratchDir);
    try {
      const { tools } = await scoped.client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names.sort()).toEqual(EXPECTED_TOOL_NAMES.filter((name) => !WRITE_TOOL_NAMES.has(name)).sort());
      for (const name of WRITE_TOOL_NAMES) expect(names).not.toContain(name);
      expect([...WRITE_TOOL_NAMES].filter((name) => !(EXPECTED_TOOL_NAMES as readonly string[]).includes(name))).toEqual([]);
      expect(Object.keys(WRITE_TOOL_CALLS).sort()).toEqual([...WRITE_TOOL_NAMES].sort());
      for (const tool of tools) expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(scoped.stderrText()).toContain('ON (writes blocked) by default');
    } finally {
      await scoped.stop();
    }
  }, 30_000);

  itE2E('rejects a direct call to every write tool, dry runs included, with no request, cache change or file change', async () => {
    const pricingDir = mkdtempSync(join(scratchDir, 'pricing-'));
    writeFileSync(
      join(pricingDir, `pricing.${STUB_FIXTURES.siteId}.json`),
      JSON.stringify({ siteId: STUB_FIXTURES.siteId, staff: { '1': 'stylist' }, sessionTypeServices: {} })
    );
    const scoped = await startScopedServer(
      { ...childEnv, MCP_READ_ONLY: 'true', MINDBODY_PRICING_MAP_DIR: pricingDir },
      scratchDir
    );
    try {
      const firstRead = resultJson(await scoped.client.callTool({ name: 'getLocations', arguments: {} }));
      const requestsBefore = stub.requests.length;
      const filesBefore = snapshotDir(pricingDir);

      for (const [name, args] of Object.entries(WRITE_TOOL_CALLS)) {
        const result = await scoped.client.callTool({ name, arguments: args });
        expect(result.isError, name).toBe(true);
        const text = JSON.stringify(result.content);
        expect(text, name).toContain('MCP_READ_ONLY');
        expect(text, name).toContain(name);
      }

      expect(stub.requests.length).toBe(requestsBefore);
      expect(snapshotDir(pricingDir)).toEqual(filesBefore);

      const secondRead = resultJson(await scoped.client.callTool({ name: 'getLocations', arguments: {} }));
      expect(secondRead).toEqual(firstRead);
      expect(stub.requests.length).toBe(requestsBefore);
    } finally {
      await scoped.stop();
      rmSync(pricingDir, { recursive: true, force: true });
    }
  }, 60_000);

  itE2E('returns the same read result with the same outbound requests as read-write mode', async () => {
    const readCalls = [
      { name: 'getLocations', arguments: {} },
      { name: 'getClients', arguments: { searchText: 'Hopper' } },
      { name: 'getClasses', arguments: { startDate: '2026-04-01', endDate: '2026-04-07' } },
    ];
    const run = async (readOnly: string) => {
      const scoped = await startScopedServer({ ...childEnv, MCP_READ_ONLY: readOnly }, scratchDir);
      try {
        const from = stub.requests.length;
        const results = [];
        for (const call of readCalls) {
          const result = await scoped.client.callTool(call);
          expect(result.isError, call.name).toBeFalsy();
          results.push(resultJson(result));
        }
        const requests = stub.requests.slice(from).map((request) => ({
          method: request.method,
          path: request.path,
          query: request.queryAll,
        }));
        return { results, requests };
      } finally {
        await scoped.stop();
      }
    };

    const readWrite = await run('false');
    const readOnly = await run('true');
    expect(readOnly.results).toEqual(readWrite.results);
    expect(readOnly.requests).toEqual(readWrite.requests);
    expect(readOnly.requests.filter((request) => request.method !== 'GET').map((request) => request.path)).toEqual([
      OAUTH_ISSUE_PATH,
    ]);
  }, 60_000);

  itE2E('re-issues the user token and replays a read once after a 401', async () => {
    const scoped = await startScopedServer({ ...childEnv, MCP_READ_ONLY: 'true' }, scratchDir);
    const clientsPath = '/public/v6/client/clients';
    const issuedBefore = stub.tokenRequests.length;
    stub.setFault('GET', clientsPath, { status: 401, body: {} });
    stub.setTokenResponder((attempt) => {
      if (attempt > issuedBefore + 1) stub.setFault('GET', clientsPath, null);
      return {
        status: 200,
        body: { TokenType: 'Bearer', AccessToken: STUB_FIXTURES.accessToken, Expires: STUB_FIXTURES.accessTokenExpiry },
      };
    });
    try {
      const from = stub.requests.length;
      const result = await scoped.client.callTool({ name: 'getClients', arguments: { searchText: 'Hopper' } });
      expect(result.isError).toBeFalsy();
      expect(resultJson(result).totalClients).toBe(1);
      expect(stub.tokenRequests.length - issuedBefore).toBe(2);
      const sent = stub.requests.slice(from).map((request) => `${request.method} ${request.path}`);
      expect(sent.filter((line) => line === `GET ${clientsPath}`)).toHaveLength(2);
      expect(sent.filter((line) => !line.startsWith('GET '))).toEqual([
        `POST ${OAUTH_ISSUE_PATH}`,
        `POST ${OAUTH_ISSUE_PATH}`,
      ]);
    } finally {
      stub.setTokenResponder(null);
      stub.clearFaults();
      await scoped.stop();
    }
  }, 30_000);

  itE2E('logs a flag override of MCP_READ_ONLY to stderr only, without credentials', async () => {
    const proc = Bun.spawn([BUN_BINARY, 'run', SERVER_ENTRY, '--allow-writes'], {
      cwd: scratchDir,
      env: { ...childEnv, MCP_READ_ONLY: 'true' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderrChunks: string[] = [];
    const decoder = new TextDecoder();
    const reading = (async () => {
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) stderrChunks.push(decoder.decode(chunk));
    })();
    try {
      const deadline = Date.now() + 10_000;
      while (!stderrChunks.join('').includes('started (STDIO)')) {
        if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`no startup line; stderr:\n${stderrChunks.join('')}`);
        await Bun.sleep(25);
      }
    } finally {
      proc.kill();
      await proc.exited;
      await reading;
    }
    const stderr = stderrChunks.join('');
    expect(stderr).toContain(
      'MCP_READ_ONLY: read-only OFF (writes allowed) via --allow-writes (incoming MCP_READ_ONLY=true; site -99)'
    );
    expect(stderr).not.toContain(STUB_FIXTURES.apiKey);
    expect(stderr).not.toContain(STUB_FIXTURES.sourcePassword);
    expect(await new Response(proc.stdout).text()).toBe('');
  }, 30_000);

  itE2E('refuses to start on an invalid MCP_READ_ONLY or conflicting flags, naming the problem', async () => {
    for (const [args, env, expected] of [
      [[], { MCP_READ_ONLY: 'yes' }, 'MCP_READ_ONLY must be true, 1, false or 0 (case-insensitive); got "yes"'],
      [['--read-only', '--allow-writes'], {}, 'cannot be used together'],
    ] as const) {
      const proc = Bun.spawn([BUN_BINARY, 'run', SERVER_ENTRY, ...args], {
        cwd: scratchDir,
        env: { ...childEnv, ...env },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exitCode, stderr, stdout] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text(),
        new Response(proc.stdout).text(),
      ]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain(expected);
      expect(stdout).toBe('');
    }
  }, 30_000);
});

describe('process health', () => {
  itE2E("tears a server down well inside the SDK's close wait, because it signals first (the server does not exit on stdin EOF)", async () => {
    const scoped = await startScopedServer(childEnv, scratchDir);
    const startedAt = Date.now();
    await scoped.stop();
    expect(Date.now() - startedAt).toBeLessThan(SDK_STDIO_CLOSE_WAITS_FOR_EXIT_MS);
  }, 20_000);

  itE2E('is still alive and answering after every call above', async () => {
    expect(transport.pid).toBeGreaterThan(0);
    expect(() => process.kill(transport.pid!, 0)).not.toThrow();

    await client.ping();

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(EXPECTED_TOOL_NAMES.length);
    expect(tools.find((tool) => tool.name === 'addClient')?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(tools.find((tool) => tool.name === 'getClasses')?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });

    const result = await client.callTool({
      name: 'getClients',
      arguments: { searchText: 'Hopper' },
    });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result).totalClients).toBe(1);
  });

  itE2E('sent Limit=200 and an Offset on every GET to a path the spec paginates (runtime counterpart of Gate 13)', () => {
    const spec = JSON.parse(readFileSync(resolve(__dirname, '../docs/openapi.json'), 'utf-8'));
    const isPaginated = (path: string) => {
      const specKey = Object.keys(spec.paths).find((key) => key.replace('/v{version}', '/v6') === path);
      const names: string[] = (spec.paths[specKey ?? '']?.get?.parameters ?? []).map(
        (p: { name: string }) => p.name.replace(/^request\./, '').toLowerCase()
      );
      return names.includes('limit') && names.includes('offset');
    };
    const gets = stub.sessionRequests.filter((request) => request.method === 'GET' && isPaginated(request.path));
    expect(gets.length).toBeGreaterThan(20);
    const unpaged = gets
      .filter((request) => request.query.Limit !== '200' || !/^\d+$/.test(request.query.Offset ?? ''))
      .map((request) => `${request.path}?Limit=${request.query.Limit}&Offset=${request.query.Offset}`);
    expect(unpaged).toEqual([]);
  });

  itE2E('made every outbound request to the loopback stub, and no others', () => {
    expect(stub.sessionRequests.length).toBeGreaterThan(stub.requests.length);
    for (const request of stub.sessionRequests) {
      expect(request.host).toBe(`127.0.0.1:${stub.port}`);
    }

    const implemented = new Set(stub.implementedPaths);
    expect(stub.sessionRequests.filter((request) => !implemented.has(request.path))).toEqual([]);
  });
});

describe('startup rejection', () => {
  const REQUIRED_VARS = [
    'MINDBODY_API_KEY',
    'MINDBODY_SITE_ID',
    'MINDBODY_SOURCE_NAME',
    'MINDBODY_SOURCE_PASSWORD',
  ];

  itE2E('exits non-zero when a required environment variable is missing', async () => {
    for (const variable of REQUIRED_VARS) {
      const env = buildStubEnv({
        apiUrl: stub.apiUrl,
        scratchDir,
        omitRequired: variable,
      });

      const proc = Bun.spawn([BUN_BINARY, 'run', SERVER_ENTRY], {
        cwd: scratchDir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const [exitCode, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text(),
      ]);

      expect(exitCode, `${variable} omitted should exit non-zero`).toBe(1);
      expect(stderr).toContain(`Missing required environment variable: ${variable}`);
    }
  }, 30_000);
});
describe('multi-site API keys — getSites never guesses', () => {
  const secondSite = { ...STUB_FIXTURES.site, Id: -98, Name: 'Neighbour Studio', TimeZone: 'Asia/Hong_Kong' };

  itE2E('pins the /site/sites lookup to the configured MINDBODY_SITE_ID', async () => {
    stub.resetLog();
    const result = await client.callTool({ name: 'getSites', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result).site.id).toBe(-99);
    const siteGets = stub.sessionRequests.filter((r) => r.path.endsWith('/public/v6/site/sites') && r.method === 'GET');
    expect(siteGets.length).toBeGreaterThan(0);
    for (const get of siteGets) {
      expect(get.queryAll['SiteIds[]']).toEqual(['-99']);
    }
  });

  itE2E('an explicit siteId reaches a second site and reports its own timezone', async () => {
    stub.sites = [STUB_FIXTURES.site, secondSite];
    try {
      const result = await client.callTool({ name: 'getSites', arguments: { siteId: '-98' } });
      expect(result.isError).toBeFalsy();
      const payload = resultJson(result);
      expect(payload.error).toBeUndefined();
      expect(payload.site).toMatchObject({ id: -98, name: 'Neighbour Studio', timeZone: 'Asia/Hong_Kong' });
    } finally {
      stub.sites = [STUB_FIXTURES.site];
    }
  });

  itE2E('a siteId the key cannot reach returns no site data, only the reachable list', async () => {
    stub.sites = [STUB_FIXTURES.site, secondSite];
    try {
      const result = await client.callTool({ name: 'getSites', arguments: { siteId: '-55' } });
      expect(result.isError).toBeFalsy();
      const payload = resultJson(result);
      expect(payload.site).toBeUndefined();
      expect(payload.error).toMatch(/returned no site|-55 is not among/);
      expect(payload.availableSites).toEqual([]);
    } finally {
      stub.sites = [STUB_FIXTURES.site];
    }
  });
});
