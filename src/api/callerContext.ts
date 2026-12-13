import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenStore } from './tokenStore.js';

export interface CallerRenewal {
  accessToken(caller: string): Promise<string>;
  afterUnauthorized(caller: string, usedAccessToken: string): Promise<string>;
}

export interface CallerContext {
  caller: string;
  tokens: TokenStore;
  renewal?: CallerRenewal;
}

const callerStorage = new AsyncLocalStorage<CallerContext>();

export function runWithCaller<T>(context: CallerContext, work: () => T): T {
  if (!context.caller) throw new Error('A caller context needs a caller');
  return callerStorage.run(context, work);
}

export function currentCaller(): CallerContext | undefined {
  return callerStorage.getStore();
}
