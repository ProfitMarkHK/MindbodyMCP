import { describe, expect, it } from 'bun:test';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  buildSmokeChildEnv,
  exitCodeFor,
  finish,
  isoDate,
  parseArgs,
  resolveSandboxEnv,
  resultLine,
  runSmokeChecks,
  SmokeFailureError,
  type SmokeFailure,
  type SmokeSession,
} from '../scripts/beta-smoke.ts';
import { STUB_FIXTURES } from './support/mindbody-stub.js';
import { clearEnvForEachTest } from './support/without-env.js';

const env = {
  MINDBODY_API_KEY: 'k-test',
  MINDBODY_SITE_ID: '-99',
  MINDBODY_SOURCE_NAME: 'source-user',
  MINDBODY_SOURCE_PASSWORD: 'pw-test',
};

const REQUIRED = [
  'getSites',
  'getLocations',
  'getStaff',
  'getClients',
  'getClasses',
  'getClientVisits',
];

interface Call {
  name: string;
  args?: Record<string, unknown>;
}

function successSession() {
  const calls: Call[] = [];
  const session: SmokeSession = {
    listTools: async () => REQUIRED,
    call: async (name, args = {}) => {
      calls.push({ name, args });
      switch (name) {
        case 'getSites':
          return { site: { id: -99 } };
        case 'getClients':
          return { clients: [{ id: '42', firstName: 'Ada', lastName: 'Lovelace' }] };
        case 'getLocations':
          return { locations: [{ id: 1 }] };
        case 'getStaff':
          return { staff: [{ id: 7 }] };
        case 'getClasses':
          return { classes: [], summary: { totalClasses: 0 } };
        case 'getClientVisits':
          return { visits: [] };
        default:
          throw new Error(`unexpected tool ${name}`);
      }
    },
    close: async () => undefined,
  };
  return { session, calls };
}

function withCall(overrides: Partial<SmokeSession>): SmokeSession {
  return {
    listTools: async () => REQUIRED,
    call: async () => ({}),
    close: async () => undefined,
    ...overrides,
  };
}

describe('beta smoke checks', () => {
  it('passes the fixed read-only sequence and proves the token on the by-name read', async () => {
    const { session, calls } = successSession();
    const result = await runSmokeChecks(session, '42');

    expect(result.failures).toEqual([]);
    expect(result.steps).toBe(8);
    expect(calls.map((call) => call.name)).toEqual([
      'getSites',
      'getClients',
      'getClients',
      'getLocations',
      'getStaff',
      'getClasses',
      'getClientVisits',
    ]);
    expect(calls[1]?.args).toEqual({ clientIds: ['42'] });
    expect(calls[2]?.args).toEqual({ searchText: 'Ada' });
  });

  it('treats a by-ID miss as a usage refusal, not a token failure', async () => {
    const session = withCall({
      call: async (name) => (name === 'getSites' ? { site: { id: -99 } } : { clients: [] }),
    });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures[0]?.kind).toBe('usage');
    expect(result.failures[0]?.step).toContain('by id');
    expect(result.failures[0]?.message).toContain('not on this site');
  });

  it('fails the token step when the by-name read returns no rows', async () => {
    const session = withCall({
      call: async (name, args = {}) => {
        if (name === 'getSites') return { site: { id: -99 } };
        if (name === 'getClients' && Array.isArray(args.clientIds)) {
          return { clients: [{ id: '42', firstName: 'Ada', lastName: 'Lovelace' }] };
        }
        if (name === 'getClients') return { clients: [] };
        return {};
      },
    });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures[0]?.kind).toBe('failure');
    expect(result.failures[0]?.step).toContain('staff token attached');
    expect(result.failures[0]?.message).toContain('0 rows');
  });

  it('does not accept a by-ID hit as the token proof when the by-name search omits the client', async () => {
    const session = withCall({
      call: async (name, args = {}) => {
        if (name === 'getSites') return { site: { id: -99 } };
        if (name === 'getClients' && Array.isArray(args.clientIds)) {
          return { clients: [{ id: '42', firstName: 'Ada', lastName: 'Lovelace' }] };
        }
        if (name === 'getClients') return { clients: [{ id: '99' }] };
        return {};
      },
    });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures[0]?.kind).toBe('failure');
    expect(result.failures[0]?.message).toContain('did not return client 42');
  });

  it('refuses a site that is not the sandbox', async () => {
    const session = withCall({ call: async () => ({ site: { id: 123 } }) });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures[0]?.kind).toBe('usage');
    expect(result.failures[0]?.step).toContain('-99 sandbox');
  });

  it('does not accept availableSites from a failed site selection', async () => {
    const session = withCall({
      call: async () => ({ error: 'SiteSelectionError', availableSites: [{ id: -99 }] }),
    });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures[0]?.kind).toBe('usage');
    expect(result.failures[0]?.message).toContain('did not resolve');
  });

  it('fails when tools/list omits a required read-only tool', async () => {
    const session = withCall({ listTools: async () => ['getSites'] });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures[0]?.kind).toBe('failure');
    expect(result.failures[0]?.step).toContain('tools/list');
    expect(result.failures[0]?.message).toContain('getLocations');
  });

  it('uses the last name when the first name is blank', async () => {
    const calls: Call[] = [];
    const session = withCall({
      call: async (name, args = {}) => {
        calls.push({ name, args });
        if (name === 'getSites') return { site: { id: -99 } };
        if (name === 'getClients' && Array.isArray(args.clientIds)) {
          return { clients: [{ id: '42', firstName: ' ', lastName: 'Lovelace' }] };
        }
        if (name === 'getClients') return { clients: [{ id: '42' }] };
        if (name === 'getLocations') return { locations: [{ id: 1 }] };
        if (name === 'getStaff') return { staff: [{ id: 7 }] };
        if (name === 'getClasses') return { classes: [], summary: {} };
        return { visits: [] };
      },
    });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures).toEqual([]);
    const search = calls.find((call) => call.name === 'getClients' && call.args?.searchText !== undefined);
    expect(search?.args?.searchText).toBe('Lovelace');
  });

  it('keeps a tool error message and does not add the call arguments', async () => {
    const session = withCall({
      call: async (name) => {
        if (name === 'getSites') return { site: { id: -99 } };
        if (name === 'getClients') return { clients: [{ id: '42', firstName: 'Ada', lastName: 'Lovelace' }] };
        throw new SmokeFailureError('getLocations failed: Mindbody said no');
      },
    });
    const result = await runSmokeChecks(session, '42');

    expect(result.failures[0]?.message).toBe('getLocations failed: Mindbody said no');
    expect(result.failures[0]?.message).not.toContain('clientIds');
  });
});

describe('beta smoke result contract', () => {
  it('formats the summary line', () => {
    expect(resultLine(9, [], '-99', '42')).toBe('BETA_SMOKE_RESULT steps=9 failures=0 site=-99 client=42');
  });

  it('maps a usage refusal over an ordinary failure', () => {
    const failure: SmokeFailure = { step: 'tool', kind: 'failure', message: 'failed' };
    const usage: SmokeFailure = { step: 'args', kind: 'usage', message: 'refused' };

    expect(exitCodeFor([])).toBe(0);
    expect(exitCodeFor([failure])).toBe(1);
    expect(exitCodeFor([failure, usage])).toBe(2);
  });

  it('prints the summary through the injected sink', () => {
    const lines: string[] = [];
    const code = finish(9, [], '-99', '42', (line) => lines.push(line));

    expect(code).toBe(0);
    expect(lines).toEqual(['BETA_SMOKE_RESULT steps=9 failures=0 site=-99 client=42']);
  });
});

describe('beta smoke configuration', () => {
  it('requires a numeric --client-id and rejects unknown flags', () => {
    expect(parseArgs(['--client-id', '42'])).toEqual({ clientId: '42' });
    expect(parseArgs(['--client-id=42'])).toEqual({ clientId: '42' });
    expect(parseArgs(['--help'])).toEqual({ help: true });
    expect(parseArgs([])).toHaveProperty('error');
    expect(parseArgs(['--client-id', 'abc'])).toHaveProperty('error');
    expect(parseArgs(['--client-id', '42', '--save'])).toHaveProperty('error');
    expect(parseArgs(['--client-id', '42', '--client-id', '43'])).toHaveProperty('error');
  });

  it('pins the sandbox and refuses an unresolved op:// reference', () => {
    expect(resolveSandboxEnv(env).MINDBODY_SITE_ID).toBe('-99');
    expect(() => resolveSandboxEnv({ ...env, MINDBODY_SITE_ID: '123' })).toThrow(/not the sandbox/);
    expect(() => resolveSandboxEnv({ ...env, MINDBODY_API_KEY: 'op://v' })).toThrow(/unresolved 1Password/);
    expect(() => resolveSandboxEnv({ ...env, MINDBODY_SOURCE_NAME: undefined })).toThrow(/MINDBODY_SOURCE_NAME/);
  });

  it('builds a child env with no ambient credentials or test namespace', () => {
    const resolved = resolveSandboxEnv(env);
    const child = buildSmokeChildEnv(
      resolved,
      {
        PATH: '/usr/bin',
        HOME: '/home/tester',
        MINDBODY_API_KEY: 'ambient',
        MINDBODY_TEST_API_KEY: 'test',
        HTTPS_PROXY: 'proxy.example',
      },
      '/tmp/scratch'
    );

    expect(child.MINDBODY_API_KEY).toBe('k-test');
    expect(child.MINDBODY_SITE_ID).toBe('-99');
    expect(child.HOME).toBe('/tmp/scratch');
    expect(child.PATH).toBe('/usr/bin');
    expect(child.HTTPS_PROXY).toBe('proxy.example');
    expect(Object.keys(child).filter((key) => key.startsWith('MINDBODY_TEST_'))).toEqual([]);
  });

  it('forwards MCP_READ_ONLY without changing its value', () => {
    const resolved = resolveSandboxEnv(env);
    for (const value of ['true', 'false', '1', '0', 'TRUE', 'FALSE', 'yes', 'ture']) {
      const child = buildSmokeChildEnv(resolved, { MCP_READ_ONLY: value }, '/tmp/scratch');
      expect(child.MCP_READ_ONLY).toBe(value);
    }
  });

  it('keeps the sandbox read-only default when MCP_READ_ONLY is unset or empty', () => {
    const resolved = resolveSandboxEnv(env);
    for (const value of [undefined, '', '   ']) {
      const child = buildSmokeChildEnv(resolved, { MCP_READ_ONLY: value }, '/tmp/scratch');
      expect(child.MCP_READ_ONLY).toBe('false');
    }
  });

  describe('with a MINDBODY variable set in this process', () => {
    clearEnvForEachTest(['MINDBODY_SITE_ID']);

    it('pins the SDK default environment to no MINDBODY variables', () => {
      process.env.MINDBODY_SITE_ID = STUB_FIXTURES.siteId;
      const inherited = getDefaultEnvironment();
      expect(Object.keys(inherited).filter((key) => key.startsWith('MINDBODY'))).toEqual([]);
    });
  });

  it('formats the class-window dates', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    expect(isoDate(0, now)).toBe('2026-01-01');
    expect(isoDate(7, now)).toBe('2026-01-08');
  });
});
