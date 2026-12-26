import { describe, expect, it } from 'bun:test';
import type { IMindbodyClient } from '../src/api/client.js';
import { SimpleCache } from '../src/cache/index.js';
import { buildImpact, readSnapshot } from '../src/tools/cancelImpact.js';
import { unprovenWalletReads } from './live/cancel-impact-reads.js';

const UNPAID_VISIT = { reason: 'the visit carries no ServiceId, so the paying service is unknown' };

function walletClient(succeeds: boolean): IMindbodyClient {
  return {
    get: async () => {
      if (!succeeds) throw new Error('boom');
      return { Client: { Id: '1', AccountBalance: 0 }, ClientServices: [], ClientMemberships: [] };
    },
    post: async () => {
      throw new Error('unexpected write');
    },
  } as unknown as IMindbodyClient;
}

async function unpaidCancelImpact(reads: { before: boolean; after: boolean }) {
  const snapshot = (succeeds: boolean) => readSnapshot('1', undefined, walletClient(succeeds), new SimpleCache());
  return buildImpact(UNPAID_VISIT, await snapshot(reads.before), await snapshot(reads.after));
}

describe('unprovenWalletReads, the live cancel-impact check', () => {
  it('names both reads when both failed, although each is timestamped', async () => {
    const problems = unprovenWalletReads(await unpaidCancelImpact({ before: false, after: false }));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('before');
    expect(problems[1]).toContain('after');
  });

  it('names a failed after read that the unpaid-visit reason hides', async () => {
    const impact = await unpaidCancelImpact({ before: true, after: false });
    expect(impact.reason).toBe(UNPAID_VISIT.reason);
    const problems = unprovenWalletReads(impact);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('after');
  });

  it('accepts a zero balance from both reads', async () => {
    expect(unprovenWalletReads(await unpaidCancelImpact({ before: true, after: true }))).toEqual([]);
  });
});
