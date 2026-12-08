import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenStore } from './tokenStore.js';
import type { CallerTokenRefresher } from './tokenRefresh.js';

export interface CallerContext {
  caller: string;
  tokens: TokenStore;
  refresh?: CallerTokenRefresher;
}

const callerStorage = new AsyncLocalStorage<CallerContext>();

export function runWithCaller<T>(context: CallerContext, work: () => T): T {
  if (!context.caller) throw new Error('A caller context needs a caller');
  return callerStorage.run(context, work);
}

export function currentCaller(): CallerContext | undefined {
  return callerStorage.getStore();
}

export function callerAccessToken(): string | undefined {
  const context = currentCaller();
  return context?.tokens.get(context.caller)?.accessToken;
}
