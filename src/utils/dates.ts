export function formatDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

export function addDays(dateStr: string, days: number): string {
  const utcMidnight = new Date(dateStr);
  utcMidnight.setUTCDate(utcMidnight.getUTCDate() + days);
  return formatDate(utcMidnight);
}

export function getWeekFromDate(startDate: string): { start: string; end: string } {
  return {
    start: startDate,
    end: addDays(startDate, 7),
  };
}

export function explicitDateRange(
  startDate: string | undefined,
  endDate: string | undefined
): { start: string; end: string } | undefined {
  if (!startDate && !endDate) return undefined;
  return { start: startDate || endDate, end: endDate || startDate };
}

export function parseDateTime(dateTimeStr: string): Date {
  return new Date(dateTimeStr);
}

export function formatTime(dateTimeStr: string): string {
  const date = parseDateTime(dateTimeStr);
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

export function getDayOfWeek(dateTimeStr: string): string {
  const date = parseDateTime(dateTimeStr);
  return date.toLocaleDateString('en-US', { weekday: 'long' });
}

export function getDateOnly(dateTimeStr: string): string {
  return dateTimeStr.split('T')[0];
}

export function getDurationInMinutes(start: string, end: string): number {
  return Math.round((wallClockMsIgnoringHostZone(end) - wallClockMsIgnoringHostZone(start)) / (1000 * 60));
}

function wallClockMsIgnoringHostZone(siteLocalDateTime: string): number {
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(siteLocalDateTime);
  return Date.parse(hasOffset ? siteLocalDateTime : `${siteLocalDateTime}Z`);
}

export function isDateInRange(date: string, start: string, end: string): boolean {
  const dateObj = new Date(date);
  const startObj = new Date(start);
  const endObj = new Date(end);
  return dateObj >= startObj && dateObj <= endObj;
}
