import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { mindbodyAuth, MindbodyAuthError } from './auth.js';
import { isPerUserAuthMode } from './authMode.js';
import { errorMessage } from '../utils/errors.js';
import { assertMethodAllowed, isReadOnlyMode } from '../readOnly.js';
import { PAGED_GET_PATHS, type PagedGetPath, type PostPath, type SingleGetPath } from './specPaths.js';

export interface PageRequestConfig extends AxiosRequestConfig {
  params: { Limit: number; Offset: number; [name: string]: unknown };
}

export interface IMindbodyClient {
  get<T>(url: SingleGetPath, config?: AxiosRequestConfig): Promise<T>;
  get<T>(url: PagedGetPath, config: PageRequestConfig): Promise<T>;
  post<T>(url: PostPath, data?: unknown, config?: AxiosRequestConfig): Promise<T>;
}

const PAGED_PATHS: ReadonlySet<string> = new Set(PAGED_GET_PATHS);

export function assertPagedGet(method: string | undefined, url: string | undefined, params: unknown): void {
  if ((method ?? 'GET').toUpperCase() !== 'GET') return;
  const path = (url ?? '').split('?')[0].replace(/\/+$/, '').toLowerCase();
  if (!PAGED_PATHS.has(path)) return;
  const p = params as Record<string, unknown> | undefined;
  if (p?.Limit === undefined || p?.Offset === undefined) {
    throw new Error(`GET ${url} is paged in docs/openapi.json and was sent without Limit and Offset; read it through fetchAllPages`);
  }
}

const REPLAYABLE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function bearerToken(header: unknown): string | undefined {
  if (typeof header !== 'string') return undefined;
  return /^Bearer\s+(.+)$/i.exec(header.trim())?.[1];
}

const isReplayable = (config: AxiosRequestConfig | undefined): boolean =>
  REPLAYABLE_METHODS.has((config?.method ?? 'GET').toUpperCase());

function isMindbodyErrorBody(value: unknown): value is { Error: { Message?: string; Code?: unknown } } {
  if (typeof value !== 'object' || value === null) return false;
  const err = (value as { Error?: unknown }).Error;
  return typeof err === 'object' && err !== null;
}

async function attachAuthHeaders<C extends AxiosRequestConfig>(config: C): Promise<C> {
  Object.assign(config.headers ?? {}, await mindbodyAuth.getAuthHeaders());
  return config;
}

export class MindbodyApiClient implements IMindbodyClient {
  private client: AxiosInstance;
  private readonly maxRetries = 3;
  private readonly retryDelay: number;
  private readonly readOnlyOverride?: boolean;

  constructor(options: { apiUrl?: string; retryDelayMs?: number; readOnly?: boolean } = {}) {
    const apiUrl = options.apiUrl ?? (process.env.MINDBODY_API_URL || 'https://api.mindbodyonline.com/public/v6');
    this.retryDelay = options.retryDelayMs ?? 1000;
    this.readOnlyOverride = options.readOnly;

    this.client = axios.create({
      baseURL: apiUrl,
      timeout: 30000,
    });

    this.client.interceptors.request.use((config) => {
      assertMethodAllowed(config.method, config.url, this.readOnlyOverride ?? isReadOnlyMode());
      return config;
    });
    this.client.interceptors.request.use(attachAuthHeaders);
    this.client.interceptors.response.use(
      (response) => response,
      (error) => this.retryOnceWithFreshTokenAfter401(error)
    );
  }

  private async retryOnceWithFreshTokenAfter401(error: any): Promise<unknown> {
    if (error.response?.status !== 401 || error.config._retried) throw error;
    error.config._retried = true;
    if (isPerUserAuthMode()) {
      Object.assign(
        error.config.headers,
        await mindbodyAuth.getAuthHeaders({ rejectedAccessToken: bearerToken(error.config.headers?.Authorization) })
      );
    } else {
      mindbodyAuth.resetTokenState();
      Object.assign(error.config.headers, await mindbodyAuth.getAuthHeaders());
    }
    return this.client.request(error.config);
  }

  private async request<T>(config: AxiosRequestConfig, retries = 0): Promise<T> {
    assertMethodAllowed(config.method, config.url, this.readOnlyOverride ?? isReadOnlyMode());
    assertPagedGet(config.method, config.url, config.params);
    try {
      const response = await this.client.request<T>(config);
      return response.data;
    } catch (error: unknown) {
      if (retries < this.maxRetries && isReplayable(config) && this.isTransient(error)) {
        await this.delay(this.retryDelay * Math.pow(2, retries));
        return this.request<T>(config, retries + 1);
      }

      const formatted = this.formatError(error);
      if (!isReplayable(config) && this.isTransient(error)) {
        throw new Error(
          `${formatted.message}. The ${(config.method ?? 'GET').toUpperCase()} ${config.url} was NOT retried: ` +
          `the server may already have applied it, and Mindbody's public API v6 documents no idempotency key ` +
          `that would make a replay safe. Reconcile before retrying: read the record back ` +
          `(appointments, visits, sales, client) and repeat the write only if it did not land.`
        );
      }
      throw formatted;
    }
  }

  private isTransient(error: unknown): boolean {
    const neverSent = error instanceof MindbodyAuthError;
    if (neverSent) return false;
    if (!axios.isAxiosError(error) || !error.response) return true;
    const isServerFault = error.response.status >= 500;
    return isServerFault;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private formatError(error: unknown): Error {
    if (error instanceof MindbodyAuthError) return error;
    if (axios.isAxiosError(error)) {
      const data = error.response?.data;
      if (isMindbodyErrorBody(data)) {
        return new Error(`Mindbody API Error: ${data.Error.Message ?? ''} (Code: ${String(data.Error.Code)})`);
      }

      if (error.response) {
        const status = error.response.status;
        const statusText = error.response.statusText;
        if (status === 401 || status === 403) {
          return new Error(
            `Mindbody Auth Error (${status}): ${statusText}. ` +
            `Check that your MINDBODY_API_KEY is valid and activated for site ${process.env.MINDBODY_SITE_ID}. ` +
            `If using source credentials, verify MINDBODY_SOURCE_NAME and MINDBODY_SOURCE_PASSWORD are correct.`
          );
        }
        return new Error(`API Error: ${status} - ${statusText}`);
      }
    }

    return new Error(`Network Error: ${errorMessage(error)}`);
  }

  get<T>(url: SingleGetPath, config?: AxiosRequestConfig): Promise<T>;
  get<T>(url: PagedGetPath, config: PageRequestConfig): Promise<T>;
  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    return this.request<T>({ ...config, method: 'GET', url });
  }

  async post<T>(url: PostPath, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    return this.request<T>({ ...config, method: 'POST', url, data });
  }
}

export const DEFAULT_PAGE_SIZE = 200;

export const MAX_PAGES = 100;

export interface FetchAllPagesOptions {
  onPage?: (page: any) => void;
  ignoreTotalResults?: boolean;
}

function paginationCount(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;
}

export async function fetchAllPages<T>(
  client: IMindbodyClient,
  url: PagedGetPath,
  params: Record<string, unknown> = {},
  listKeys: string | string[],
  pageSize: number = DEFAULT_PAGE_SIZE,
  options: FetchAllPagesOptions = {}
): Promise<{ items: T[]; totalResults: number }> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`fetchAllPages: pageSize must be a positive integer, got ${pageSize}`);
  }

  const items: T[] = [];
  const keys = Array.isArray(listKeys) ? listKeys : [listKeys];
  let offset = 0;
  let totalResults: number | undefined;
  let effectivePageSize: number | undefined;
  const seen = new Set<string>();
  let previousPage = new Set<string>();

  for (let page = 0; ; page += 1) {
    if (page >= MAX_PAGES) {
      const of = totalResults === undefined ? '' : ` of TotalResults=${totalResults}`;
      throw new Error(
        `fetchAllPages: GET ${url} exceeded MAX_PAGES=${MAX_PAGES} ` +
          `(${items.length} items fetched${of} at Limit=${pageSize}); refusing to return a truncated result`
      );
    }

    const response = await client.get<any>(url, {
      params: {
        ...params,
        Limit: pageSize,
        Offset: offset,
      },
    });
    options.onPage?.(response);

    const pageItems: T[] = keys.flatMap((key) => (Array.isArray(response?.[key]) ? response[key] : []));
    const pagination = response?.PaginationResponse;
    const reportedTotal = options.ignoreTotalResults ? undefined : paginationCount(pagination?.TotalResults);

    if (pageItems.length === 0) {
      const totalPromisedByPagesWithRows = totalResults;
      const promised = totalPromisedByPagesWithRows ?? reportedTotal;
      if (promised !== undefined && items.length < promised) {
        throw new Error(
          `fetchAllPages: GET ${url} returned an empty page at Offset=${offset} ` +
            `(${items.length} items fetched of TotalResults=${promised}); refusing to return a truncated result`
        );
      }
      break;
    }

    if (reportedTotal !== undefined) {
      totalResults = reportedTotal;
    }

    const rows = pageItems.map((item) => JSON.stringify(item));
    if (serverIgnoresOffset(rows, seen, previousPage)) {
      throw new Error(
        `fetchAllPages: GET ${url} returned a page at Offset=${offset} whose ${rows.length} row(s) were all received ` +
          `already; the server appears to ignore Offset (${items.length} items fetched before the repeat)`
      );
    }
    rows.forEach((row) => seen.add(row));
    previousPage = new Set(rows);

    if (totalResults !== undefined && items.length + pageItems.length > totalResults) {
      throw new Error(
        `fetchAllPages: GET ${url} returned ${items.length + pageItems.length} rows by Offset=${offset} ` +
          `but reports TotalResults=${totalResults}; the response is inconsistent, refusing to return it`
      );
    }

    items.push(...pageItems);
    offset += pageItems.length;

    if (totalResults !== undefined) {
      if (items.length === totalResults) break;
      continue;
    }

    if (effectivePageSize === undefined) {
      const requestedLimit = paginationCount(pagination?.RequestedLimit);
      effectivePageSize =
        requestedLimit !== undefined && requestedLimit > 0
          ? Math.min(requestedLimit, pageItems.length)
          : pageItems.length;
    }
    if (pageItems.length < effectivePageSize) {
      break;
    }
  }

  return { items, totalResults: totalResults ?? items.length };
}

function serverIgnoresOffset(
  pageRows: string[],
  everyRowSoFar: ReadonlySet<string>,
  previousPageRows: ReadonlySet<string>
): boolean {
  if (pageRows.length === 1) return previousPageRows.has(pageRows[0]);
  return pageRows.every((row) => everyRowSoFar.has(row));
}

export const mindbodyClient = new MindbodyApiClient();
