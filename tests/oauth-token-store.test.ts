import { describe, expect, it, spyOn } from 'bun:test';
import { join } from 'node:path';
import { loadConfig, runProbe } from '../scripts/oauth-probe.ts';
import type { CommandResult, CommandSpec } from '../scripts/op-sat.ts';
import { STUB_FIXTURES } from './support/mindbody-stub.ts';
import {
  decodeStoredRefreshToken,
  decodeStoredToken,
  encodeStoredToken,
  forgetRefreshToken,
  forgetToken,
  loadRefreshToken,
  loadToken,
  oauthRefreshTokenSlot,
  oauthTokenSlot,
  saveRefreshToken,
  saveToken,
  type StoredRefreshToken,
  type TokenStoreContext,
} from '../scripts/oauth-token-store.ts';

const SAMPLE = 'eyJ.fake-access.sig';
const NOW = new Date('2026-12-04T10:00:00Z');

function store(platform: NodeJS.Platform, results: CommandResult[] = []): TokenStoreContext & { calls: CommandSpec[] } {
  const calls: CommandSpec[] = [];
  return {
    calls,
    platform,
    localAppData: '/fake/appdata',
    runner: {
      run(spec) {
        calls.push(spec);
        return results.shift() ?? { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  };
}

describe('oauth token store slots', () => {
  it('gives each site its own slot, apart from the SAT', () => {
    expect(oauthTokenSlot('220689')).toMatchObject({ macService: 'mindbody-oauth-token', macAccount: 'site-220689', windowsFile: 'site-220689.bin' });
    expect(oauthTokenSlot('-99').linuxAccount).toBe('site--99');
    expect(() => oauthTokenSlot('../x')).toThrow(/Bad site ID/);
  });
});

describe('oauth token encoding', () => {
  it('round-trips a token for its site until a minute before expiry', () => {
    const text = encodeStoredToken(SAMPLE, '-99', 3600, NOW);
    expect(decodeStoredToken(text, '-99', NOW)).toEqual({ accessToken: SAMPLE, siteId: '-99', expiresAt: '2026-12-04T11:00:00.000Z' });
    expect(decodeStoredToken(text, '-99', new Date('2026-12-04T10:59:30Z'))).toMatchObject({ problem: expect.stringMatching(/expired/) });
  });

  it('refuses another site, a broken entry or an incomplete one', () => {
    const text = encodeStoredToken(SAMPLE, '-99', 3600, NOW);
    expect(decodeStoredToken(text, '220689', NOW)).toMatchObject({ problem: expect.stringMatching(/for site -99/) });
    expect(decodeStoredToken('not json', '-99', NOW)).toMatchObject({ problem: expect.stringMatching(/not readable/) });
    expect(decodeStoredToken('{"siteId":"-99"}', '-99', NOW)).toMatchObject({ problem: expect.stringMatching(/incomplete/) });
  });
});

describe('oauth token store commands', () => {
  it('writes the token on stdin, never in argv', async () => {
    const ctx = store('win32');
    await saveToken(SAMPLE, '-99', 3600, ctx, NOW);
    const [call] = ctx.calls;
    expect(call.args.join(' ')).not.toContain(SAMPLE);
    expect(call.input).toContain(SAMPLE);
    expect(call.env?.MB_OP_SAT_PATH).toBe(join('/fake/appdata', 'mindbody-oauth-token', 'site--99.bin'));
  });

  it('reads a usable token back, and deletes an expired one', async () => {
    const fresh = store('linux', [{ exitCode: 0, stdout: encodeStoredToken(SAMPLE, '-99', 3600, NOW), stderr: '' }]);
    expect(await loadToken('-99', fresh, NOW)).toMatchObject({ accessToken: SAMPLE });
    expect(fresh.calls[0].args).toEqual(['lookup', 'service', 'mindbody-oauth-token', 'account', 'site--99']);

    const stale = store('linux', [{ exitCode: 0, stdout: encodeStoredToken(SAMPLE, '-99', 30, NOW), stderr: '' }]);
    expect(await loadToken('-99', stale, NOW)).toMatchObject({ problem: expect.stringMatching(/expired/) });
    expect(stale.calls[1].args).toEqual(['clear', 'service', 'mindbody-oauth-token', 'account', 'site--99']);
  });

  it('reports a missing token without showing store output', async () => {
    const ctx = store('darwin', [{ exitCode: 44, stdout: '', stderr: 'could not be found' }]);
    expect(await loadToken('-99', ctx, NOW)).toEqual({ problem: 'no stored token for site -99' });
    expect(ctx.calls[0].args).toEqual(['find-generic-password', '-a', 'site--99', '-s', 'mindbody-oauth-token', '-w']);
  });

  it('deletes through the platform store', async () => {
    const ctx = store('darwin');
    await forgetToken('220689', ctx);
    expect(ctx.calls[0].args).toEqual(['delete-generic-password', '-a', 'site-220689', '-s', 'mindbody-oauth-token']);
    await expect(forgetToken('220689', store('darwin', [{ exitCode: 1, stdout: '', stderr: '' }]))).rejects.toThrow(/Unable to delete/);
  });
});

describe('deleting a token that is not stored', () => {
  const macosItemNotFound: CommandResult = { exitCode: 44, stdout: '', stderr: '' };

  it('counts the macOS "item not found" exit code as deleted', async () => {
    await forgetToken('-99', store('darwin', [macosItemNotFound]));
    await forgetRefreshToken('-99', store('darwin', [macosItemNotFound]));
  });

  it('still fails on that exit code elsewhere, where it has no such meaning', async () => {
    await expect(forgetToken('-99', store('linux', [macosItemNotFound]))).rejects.toThrow(/Unable to delete/);
  });
});

describe('oauth-probe --forget-token', () => {
  const cfg = loadConfig({ MB_OAUTH_CLIENT_ID: 'client-123', MINDBODY_API_KEY: STUB_FIXTURES.apiKey });
  const servicesDeleted = (ctx: { calls: CommandSpec[] }) => ctx.calls.map((call) => call.args.at(-1));

  it('deletes the refresh token on macOS when no access token is stored', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ctx = store('darwin', [{ exitCode: 44, stdout: '', stderr: '' }]);
      expect(await runProbe(cfg, { urlOnly: false, forgetToken: true }, ctx)).toBe(0);
      expect(servicesDeleted(ctx)).toEqual(['mindbody-oauth-token', 'mindbody-oauth-refresh-token']);
    } finally {
      log.mockRestore();
    }
  });

  it('tries the refresh token even when deleting the access token fails, then reports the failure', async () => {
    const ctx = store('darwin', [{ exitCode: 1, stdout: '', stderr: '' }]);
    await expect(runProbe(cfg, { urlOnly: false, forgetToken: true }, ctx)).rejects.toThrow('Unable to delete the OAuth token for site -99 from the OS store');
    expect(servicesDeleted(ctx)).toEqual(['mindbody-oauth-token', 'mindbody-oauth-refresh-token']);
  });
});

const REFRESH: StoredRefreshToken = {
  refreshToken: 'fake-refresh-token-value',
  siteId: '-99',
  clientId: 'client-123',
  issuedAt: '2026-12-04T10:00:00.000Z',
  signedInAt: '2026-12-04T10:00:00.000Z',
  userType: 'MindbodyAccountStaff',
  subscriberId: '-99',
};

describe('oauth refresh token store', () => {
  it('keeps refresh tokens in their own slot per site, apart from access tokens', () => {
    expect(oauthRefreshTokenSlot('-99')).toMatchObject({ macService: 'mindbody-oauth-refresh-token', macAccount: 'site--99', windowsFile: 'site--99.bin' });
    expect(oauthRefreshTokenSlot('-99').windowsDir).not.toBe(oauthTokenSlot('-99').windowsDir);
    expect(() => oauthRefreshTokenSlot('x')).toThrow(/Bad site ID/);
  });

  it('round-trips an entry with no stated expiry, long after the access token would have expired', async () => {
    const ctx = store('win32');
    await saveRefreshToken(REFRESH, ctx);
    const [install] = ctx.calls;
    expect(install.args.join(' ')).not.toContain(REFRESH.refreshToken);
    expect(install.env?.MB_OP_SAT_PATH).toBe(join('/fake/appdata', 'mindbody-oauth-refresh-token', 'site--99.bin'));
    const later = new Date('2026-12-05T11:00:00Z');
    const back = store('win32', [{ exitCode: 0, stdout: install.input!, stderr: '' }]);
    expect(await loadRefreshToken('-99', 'client-123', back, later)).toEqual(REFRESH);
  });

  it('discards an expired or broken entry but keeps one that belongs to another client', async () => {
    const expired = JSON.stringify({ ...REFRESH, expiresAt: '2026-12-05T00:00:00.000Z' });
    const now = new Date('2026-12-06T00:00:00Z');
    expect(decodeStoredRefreshToken(expired, '-99', 'client-123', now)).toMatchObject({ discard: true, problem: expect.stringMatching(/expired/) });
    expect(decodeStoredRefreshToken('nope', '-99', 'client-123', now)).toMatchObject({ discard: true });
    expect(decodeStoredRefreshToken(JSON.stringify({ ...REFRESH, issuedAt: '' }), '-99', 'client-123', now)).toMatchObject({ discard: true, problem: expect.stringMatching(/incomplete/) });
    expect(decodeStoredRefreshToken(JSON.stringify(REFRESH), '-99', 'other', now)).toMatchObject({ discard: false, problem: expect.stringMatching(/another OAuth client/) });

    const stale = store('linux', [{ exitCode: 0, stdout: expired, stderr: '' }]);
    await loadRefreshToken('-99', 'client-123', stale, now);
    expect(stale.calls[1].args).toEqual(['clear', 'service', 'mindbody-oauth-refresh-token', 'account', 'site--99']);
    const foreign = store('linux', [{ exitCode: 0, stdout: JSON.stringify(REFRESH), stderr: '' }]);
    await loadRefreshToken('-99', 'other', foreign, now);
    expect(foreign.calls).toHaveLength(1);
  });

  it('reports a missing refresh token, refuses an empty one, and deletes through the platform store', async () => {
    expect(await loadRefreshToken('-99', 'client-123', store('darwin', [{ exitCode: 44, stdout: '', stderr: 'x' }]))).toMatchObject({ problem: 'no stored refresh token for site -99' });
    await expect(saveRefreshToken({ ...REFRESH, refreshToken: '' }, store('darwin'))).rejects.toThrow(/empty/);
    const ctx = store('darwin');
    await forgetRefreshToken('-99', ctx);
    expect(ctx.calls[0].args).toEqual(['delete-generic-password', '-a', 'site--99', '-s', 'mindbody-oauth-refresh-token']);
  });
});
