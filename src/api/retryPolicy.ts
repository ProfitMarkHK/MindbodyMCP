import axios from 'axios';
import { MindbodyAuthError } from './auth.js';

export type RequestFailure = 'unauthorized' | 'transient' | 'final';

export type RetryStep = 'reauth' | 'backoff' | 'fail' | 'fail-unreconciled';

export interface RetryState {
  reauthUsed: boolean;
  backoffs: number;
}

export const MAX_BACKOFFS = 3;

const REPLAYABLE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export const isReplayableMethod = (method: string | undefined): boolean =>
  REPLAYABLE_METHODS.has((method ?? 'GET').toUpperCase());

export function classifyFailure(error: unknown): RequestFailure {
  if (error instanceof MindbodyAuthError) return 'final';
  if (!axios.isAxiosError(error) || !error.response) return 'transient';
  if (error.response.status === 401) return 'unauthorized';
  return error.response.status >= 500 ? 'transient' : 'final';
}

export function nextStep(failure: RequestFailure, state: RetryState, method: string | undefined): RetryStep {
  switch (failure) {
    case 'unauthorized':
      return state.reauthUsed ? 'fail' : 'reauth';
    case 'transient':
      if (!isReplayableMethod(method)) return 'fail-unreconciled';
      return state.backoffs < MAX_BACKOFFS ? 'backoff' : 'fail';
    case 'final':
      return 'fail';
    default: {
      const unhandled: never = failure;
      throw new Error(`unhandled request failure: ${String(unhandled)}`);
    }
  }
}
