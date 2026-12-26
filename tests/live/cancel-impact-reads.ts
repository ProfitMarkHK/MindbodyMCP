import type { CancelImpact } from '../../src/tools/cancelImpact.js';

export function unprovenWalletReads(impact: CancelImpact): string[] {
  const balances = { before: impact.accountBalanceBefore, after: impact.accountBalanceAfter };
  return Object.entries(balances)
    .filter(([, balance]) => !Number.isFinite(balance))
    .map(([read]) => `the ${read} read returned no account balance`);
}
