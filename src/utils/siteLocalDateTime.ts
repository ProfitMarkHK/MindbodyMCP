const SITE_LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SITE_LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

export function isSiteLocalDate(value: unknown): value is string {
  return typeof value === 'string' && SITE_LOCAL_DATE.test(value);
}

export function isCalendarDate(value: unknown): value is string {
  if (!isSiteLocalDate(value)) return false;
  const utcMidnight = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(utcMidnight.getTime()) && utcMidnight.toISOString().startsWith(value);
}

export function isSiteLocalDateTime(value: unknown): value is string {
  return typeof value === 'string' && SITE_LOCAL_DATE_TIME.test(value);
}

export function padToSeconds(value: string): string {
  return value.length === 16 ? `${value}:00` : value;
}
