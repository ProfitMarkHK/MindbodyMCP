import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { mindbodyAuth, MindbodyAuthError } from './auth.js';
import { usesCallerTokens } from './authMode.js';
import { errorMessage } from '../utils/errors.js';
import { assertMethodAllowed, isReadOnlyMode } from '../readOnly.js';
import { PageReadAhead } from './pageReadAhead.js';
import { UnknownWriteOutcomeError } from './unknownWriteOutcomeError.js';
import { mayHaveReachedMindbodyUnanswered } from './writeOutcome.js';
import { classifyFailure, isReplayableMethod, nextStep, type RetryState } from './retryPolicy.js';
import { PAGED_GET_PATHS, type DeletePath, type PagedGetPath, type PostPath, type SingleGetPath } from './specPaths.js';

export interface PageRequestConfig extends AxiosRequestConfig {
  params: { Limit: number; Offset: number; [name: string]: unknown };
}

export interface IMindbodyClient {
  get<T>(url: SingleGetPath, config?: AxiosRequestConfig): Promise<T>;
  get<T>(url: PagedGetPath, config: PageRequestConfig): Promise<T>;
  post<T>(url: PostPath, data?: unknown, config?: AxiosRequestConfig): Promise<T>;
  delete<T>(url: DeletePath, config?: AxiosRequestConfig): Promise<T>;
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

function isMindbodyErrorBody(value: unknown): value is { Error: { Message?: string; Code?: unknown } } {
  if (typeof value !== 'object' || value === null) return false;
  const err = (value as { Error?: unknown }).Error;
  return typeof err === 'object' && err !== null;
}

function requestMethod(config: AxiosRequestConfig): string {
  return (config.method ?? 'GET').toUpperCase();
}

function requestPath(config: AxiosRequestConfig): string {
  return String(config.url ?? '').split('?')[0];
}

function isEmptyContactLogDeletion(config: AxiosRequestConfig, response: AxiosResponse): boolean {
  return config.method === 'DELETE' && config.url === '/client/deletecontactlog' &&
    response.status === 200 && response.data === '';
}

function isUnreadableReply(data: unknown): boolean {
  return typeof data === 'string' || data === undefined;
}

function unreadableReplyError(config: AxiosRequestConfig, status: number): Error {
  const method = requestMethod(config);
  const path = requestPath(config);
  const base = `Mindbody API Error: ${method} ${path} returned HTTP ${status} with an unreadable body (not valid JSON)`;
  if (isReplayableMethod(method)) {
    return new Error(`${base}; refusing to return an empty or partial result`);
  }
  return new UnknownWriteOutcomeError(
    `${base}. The ${method} ${path} was NOT retried: the write may already have been applied by the server, ` +
      `and Mindbody's public API v6 documents no idempotency key that would make a replay safe. ` +
      `Reconcile before retrying: read the record back (appointments, visits, sales, client) and repeat the write only if it did not land.`
  );
}

function headerValue(headers: Record<string, unknown> | undefined, name: string): string {
  if (!headers) return '';
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
  const value = key ? headers[key] : undefined;
  return typeof value === 'string' ? value : '';
}

function bearerToken(headers: Record<string, unknown> | undefined): string {
  const header = headerValue(headers, 'authorization');
  return header.toLowerCase().startsWith('bearer ') ? header.slice('bearer '.length) : '';
}

function withoutWriteRedirects(config: AxiosRequestConfig): AxiosRequestConfig {
  return isReplayableMethod(config.method) ? config : { ...config, maxRedirects: 0 };
}

async function attachAuthHeaders<C extends AxiosRequestConfig>(config: C): Promise<C> {
  Object.assign(config.headers ?? {}, await mindbodyAuth.getAuthHeaders());
  return config;
}

export class MindbodyApiClient implements IMindbodyClient {
  private client: AxiosInstance;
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

    this.client.interceptors.request.use(attachAuthHeaders);
    this.client.interceptors.request.use((config) => {
      assertMethodAllowed(config.method, config.url, this.readOnlyOverride ?? isReadOnlyMode());
      return config;
    });
  }

  private async request<T>(config: AxiosRequestConfig): Promise<T> {
    assertMethodAllowed(config.method, config.url, this.readOnlyOverride ?? isReadOnlyMode());
    assertPagedGet(config.method, config.url, config.params);
    const state: RetryState = { reauthUsed: false, backoffs: 0 };
    for (;;) {
      let response: AxiosResponse<T>;
      try {
        response = await this.client.request<T>(withoutWriteRedirects(config));
      } catch (error: unknown) {
        const step = nextStep(classifyFailure(error), state, config.method);
        if (step === 'reauth') {
          state.reauthUsed = true;
          await this.reauthenticate(error);
        } else if (step === 'backoff') {
          await this.delay(this.retryDelay * Math.pow(2, state.backoffs));
          state.backoffs += 1;
        } else {
          throw this.terminalError(config, error);
        }
        continue;
      }
      if (isEmptyContactLogDeletion(config, response)) {
        return undefined;
      }
      if (isUnreadableReply(response.data)) {
        throw unreadableReplyError(config, response.status);
      }
      return response.data;
    }
  }

  private async reauthenticate(unauthorized: unknown): Promise<void> {
    if (!usesCallerTokens()) {
      mindbodyAuth.resetTokenState();
      return;
    }
    const failedHeaders = axios.isAxiosError(unauthorized) ? unauthorized.config?.headers : undefined;
    await mindbodyAuth.renewCallerToken(bearerToken(failedHeaders as Record<string, unknown> | undefined));
  }

  private terminalError(config: AxiosRequestConfig, error: unknown): Error {
    const outcomeUnknown = !isReplayableMethod(config.method) && mayHaveReachedMindbodyUnanswered(error);
    return outcomeUnknown ? this.unreconciledError(config, error) : this.formatError(error);
  }

  private unreconciledError(config: AxiosRequestConfig, error: unknown): UnknownWriteOutcomeError {
    return new UnknownWriteOutcomeError(
      `${this.formatError(error).message}. The ${requestMethod(config)} ${requestPath(config)} was NOT retried: ` +
      `the server may already have applied it, and Mindbody's public API v6 documents no idempotency key ` +
      `that would make a replay safe. Reconcile before retrying: read the record back ` +
      `(appointments, visits, sales, client) and repeat the write only if it did not land.`
    );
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

  async delete<T>(url: DeletePath, config?: AxiosRequestConfig): Promise<T> {
    return this.request<T>({ ...config, method: 'DELETE', url });
  }
}

export const DEFAULT_PAGE_SIZE = 200;

export const MAX_PAGES = 100;

export interface FetchAllPagesOptions {
  onPage?: (page: any) => void;
  ignoreTotalResults?: boolean;
  pagesAhead?: number;
}

export const LONG_READ_PAGES_AHEAD = 4;

function paginationCount(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;
}

interface PagingState {
  offset: number;
  totalResults: number | undefined;
  effectivePageSize: number | undefined;
  seen: Set<string>;
  previousPage: Set<string>;
}

function assertPageBudget(
  page: number,
  url: string,
  pageSize: number,
  fetched: number,
  totalResults: number | undefined
): void {
  if (page < MAX_PAGES) return;
  const of = totalResults === undefined ? '' : ` of TotalResults=${totalResults}`;
  throw new Error(
    `fetchAllPages: GET ${url} exceeded MAX_PAGES=${MAX_PAGES} ` +
      `(${fetched} items fetched${of} at Limit=${pageSize}); refusing to return a truncated result`
  );
}

function assertNotTruncatedBeforeEmptyPage(
  url: string,
  offset: number,
  fetched: number,
  promised: number | undefined
): void {
  if (promised === undefined || fetched >= promised) return;
  throw new Error(
    `fetchAllPages: GET ${url} returned an empty page at Offset=${offset} ` +
      `(${fetched} items fetched of TotalResults=${promised}); refusing to return a truncated result`
  );
}

function assertOffsetNotIgnored(
  url: string,
  offset: number,
  rows: string[],
  paging: PagingState,
  fetched: number
): void {
  if (!serverIgnoresOffset(rows, paging.seen, paging.previousPage)) return;
  throw new Error(
    `fetchAllPages: GET ${url} returned a page at Offset=${offset} whose ${rows.length} row(s) were all received ` +
      `already; the server appears to ignore Offset (${fetched} items fetched before the repeat)`
  );
}

function assertTotalConsistent(
  url: string,
  offset: number,
  fetchedAfterPage: number,
  totalResults: number | undefined
): void {
  if (totalResults === undefined || fetchedAfterPage <= totalResults) return;
  throw new Error(
    `fetchAllPages: GET ${url} returned ${fetchedAfterPage} rows by Offset=${offset} ` +
      `but reports TotalResults=${totalResults}; the response is inconsistent, refusing to return it`
  );
}

function effectivePageSizeOf(pagination: { RequestedLimit?: unknown } | undefined, rowsOnPage: number): number {
  const requestedLimit = paginationCount(pagination?.RequestedLimit);
  return requestedLimit !== undefined && requestedLimit > 0
    ? Math.min(requestedLimit, rowsOnPage)
    : rowsOnPage;
}

type PageOutcome = 'continue' | 'done';

function assertPageSize(pageSize: number): void {
  if (Number.isInteger(pageSize) && pageSize >= 1) return;
  throw new RangeError(`fetchAllPages: pageSize must be a positive integer, got ${pageSize}`);
}

function keysOf(listKeys: string | string[]): string[] {
  return Array.isArray(listKeys) ? listKeys : [listKeys];
}

function pageItemsOf<T>(response: any, keys: string[]): T[] {
  return keys.flatMap((key) => (Array.isArray(response?.[key]) ? response[key] : []));
}

function nextPageOutcome(
  paging: PagingState,
  pagination: unknown,
  rowsOnPage: number,
  fetched: number
): PageOutcome {
  if (paging.totalResults !== undefined) {
    return fetched === paging.totalResults ? 'done' : 'continue';
  }
  paging.effectivePageSize ??= effectivePageSizeOf(pagination, rowsOnPage);
  return rowsOnPage < paging.effectivePageSize ? 'done' : 'continue';
}

function collectPage<T>(
  response: any,
  url: string,
  keys: string[],
  ignoreTotalResults: boolean | undefined,
  paging: PagingState,
  items: T[]
): PageOutcome {
  const pageItems = pageItemsOf<T>(response, keys);
  const pagination = response?.PaginationResponse;
  const reportedTotal = ignoreTotalResults ? undefined : paginationCount(pagination?.TotalResults);

  if (pageItems.length === 0) {
    assertNotTruncatedBeforeEmptyPage(url, paging.offset, items.length, paging.totalResults ?? reportedTotal);
    return 'done';
  }

  if (reportedTotal !== undefined) {
    paging.totalResults = reportedTotal;
  }

  const rows = pageItems.map((item) => JSON.stringify(item));
  assertOffsetNotIgnored(url, paging.offset, rows, paging, items.length);
  rows.forEach((row) => paging.seen.add(row));
  paging.previousPage = new Set(rows);

  assertTotalConsistent(url, paging.offset, items.length + pageItems.length, paging.totalResults);

  items.push(...pageItems);
  paging.offset += pageItems.length;

  return nextPageOutcome(paging, pagination, pageItems.length, items.length);
}

function planAfterFullFirstPage(pages: PageReadAhead, offset: number, pageSize: number, firstPage: any): void {
  if (offset !== pageSize) return;
  pages.plan(offset, paginationCount(firstPage?.PaginationResponse?.TotalResults) ?? 0);
}

export async function fetchAllPages<T>(
  client: IMindbodyClient,
  url: PagedGetPath,
  params: Record<string, unknown> = {},
  listKeys: string | string[],
  pageSize: number = DEFAULT_PAGE_SIZE,
  options: FetchAllPagesOptions = {}
): Promise<{ items: T[]; totalResults: number }> {
  assertPageSize(pageSize);

  const items: T[] = [];
  const keys = keysOf(listKeys);
  const paging: PagingState = {
    offset: 0,
    totalResults: undefined,
    effectivePageSize: undefined,
    seen: new Set<string>(),
    previousPage: new Set<string>(),
  };

  const requestPage = (offset: number) =>
    client.get<any>(url, { params: { ...params, Limit: pageSize, Offset: offset } });
  const pages = new PageReadAhead(requestPage, pageSize, options.pagesAhead);

  for (let page = 0; ; page += 1) {
    assertPageBudget(page, url, pageSize, items.length, paging.totalResults);

    const response = await pages.read(paging.offset);
    options.onPage?.(response);

    if (collectPage<T>(response, url, keys, options.ignoreTotalResults, paging, items) === 'done') break;
    if (page === 0) planAfterFullFirstPage(pages, paging.offset, pageSize, response);
  }

  return { items, totalResults: paging.totalResults ?? items.length };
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
