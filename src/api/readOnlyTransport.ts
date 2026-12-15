import axios, { type AxiosInstance } from 'axios';
import { assertMethodAllowed, isReadOnlyMode } from '../readOnly.js';

function mindbodyOrigin(): string | undefined {
  try {
    return new URL(process.env.MINDBODY_API_URL || 'https://api.mindbodyonline.com/public/v6').origin;
  } catch {
    return undefined;
  }
}

type FetchInput = string | URL | Request;

function fetchUrl(input: FetchInput): string | undefined {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url;
}

function fetchMethod(input: FetchInput, init?: RequestInit): string {
  return (init?.method ?? (input as Request).method ?? 'GET').toUpperCase();
}

function targetsMindbody(url: string | undefined): boolean {
  if (url === undefined) return false;
  const origin = mindbodyOrigin();
  if (origin === undefined) return true;
  try {
    return new URL(url).origin === origin;
  } catch {
    return true;
  }
}

export function guardedFetch(realFetch: typeof fetch): typeof fetch {
  return (async (input: FetchInput, init?: RequestInit) => {
    const url = fetchUrl(input);
    if (targetsMindbody(url)) assertMethodAllowed(fetchMethod(input, init), url);
    return realFetch(input, init);
  }) as typeof fetch;
}

export function installReadOnlyAxiosGuard(instance: AxiosInstance): number {
  return instance.interceptors.request.use((config) => {
    assertMethodAllowed(config.method, config.url);
    return config;
  });
}

export function installReadOnlyGuards(): number {
  const axiosGuard = installReadOnlyAxiosGuard(axios);
  if (isReadOnlyMode()) globalThis.fetch = guardedFetch(globalThis.fetch);
  return axiosGuard;
}
