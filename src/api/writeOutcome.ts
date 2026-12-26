import axios, { type AxiosError } from 'axios';

const AXIOS_REJECTIONS_BEFORE_DISPATCH: ReadonlySet<string> = new Set([
  'ERR_BAD_REQUEST',
  'ERR_BAD_OPTION',
  'ERR_BAD_OPTION_VALUE',
  'ERR_DEPRECATED',
  'ERR_FORM_DATA_DEPTH_EXCEEDED',
  'ERR_INVALID_URL',
  'ERR_NOT_SUPPORT',
]);

function rejectedBeforeDispatch(error: AxiosError): boolean {
  return !error.request && AXIOS_REJECTIONS_BEFORE_DISPATCH.has(error.code ?? '');
}

function isRefusal(status: number): boolean {
  return status >= 400 && status < 500;
}

export function mayHaveReachedMindbodyUnanswered(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  if (error.response) return !isRefusal(error.response.status);
  return !rejectedBeforeDispatch(error);
}
