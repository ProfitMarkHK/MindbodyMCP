import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import type { CommandResult, CommandSpec } from '../scripts/op-sat.ts';
import {
  decodeStoredToken,
  encodeStoredToken,
  forgetToken,
  loadToken,
  oauthTokenSlot,
  saveToken,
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
