import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { ClientPurchaseRecord } from '../types/mindbody.js';
import { addDays, getDateOnly } from '../utils/dates.js';
import { isCalendarDate } from '../utils/siteLocalDateTime.js';
import { defaultDateRange, saleStampConverter } from '../utils/siteTime.js';

export const CLIENT_PURCHASES_DEFAULT_DAYS = 365;

const FIRST_SUPPORTED_YEAR = 1900;
const LAST_SUPPORTED_YEAR = 2100;
const SUPPORTED_YEARS = `${FIRST_SUPPORTED_YEAR} to ${LAST_SUPPORTED_YEAR}`;

export interface GetClientPurchasesOptions {
  startDate?: string;
  endDate?: string;
  saleId?: number;
}

const dayStart = (d: string) => (d.includes('T') ? d : `${d}T00:00:00`);
const dayEnd = (d: string) => (d.includes('T') ? d : `${d}T23:59:59`);

function toPurchase(r: ClientPurchaseRecord, saleTime: (stamp: string | undefined) => string | undefined) {
  const s = r.Sale;
  return {
    description: r.Description,
    price: r.Price,
    amountPaid: r.AmountPaid,
    discount: r.Discount,
    tax: r.Tax,
    returned: r.Returned,
    quantity: r.Quantity,
    accountPayment: r.AccountPayment,
    sale: s && {
      id: s.Id,
      saleDateTime: saleTime(s.SaleDateTime),
      locationId: s.LocationId,
      purchasedItems: (s.PurchasedItems ?? []).map((i) => ({
        id: i.Id,
        isService: i.IsService,
        description: i.Description,
        unitPrice: i.UnitPrice,
        quantity: i.Quantity,
        totalAmount: i.TotalAmount,
        returned: i.Returned,
        contractId: i.ContractId,
        expDate: i.ExpDate,
        activeDate: i.ActiveDate,
      })),
      payments: (s.Payments ?? []).map((p) => ({
        id: p.Id,
        amount: p.Amount,
        method: p.Method,
        type: p.Type,
        transactionId: p.TransactionId,
      })),
    },
  };
}

type DateField = 'startDate' | 'endDate';

function suppliedDate(field: DateField, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `getClientPurchases ${field} must be YYYY-MM-DD or a timestamp that starts with one; got ${typeof value === 'string' ? 'an empty string' : `a value of type ${typeof value}`}. Leave it out to use the default`
    );
  }
  return value;
}

function calendarDayOf(field: DateField, value: string): string {
  const day = getDateOnly(value);
  if (!isCalendarDate(day)) {
    throw new Error(
      `getClientPurchases ${field} must be YYYY-MM-DD or a timestamp that starts with one, and a valid calendar date; got "${value}"`
    );
  }
  return day;
}

function isSupportedYear(day: string): boolean {
  const year = Number(day.slice(0, 4));
  return year >= FIRST_SUPPORTED_YEAR && year <= LAST_SUPPORTED_YEAR;
}

function loneDayOf(field: DateField, value: string): string {
  const day = calendarDayOf(field, value);
  if (!isSupportedYear(day)) {
    throw new Error(`getClientPurchases ${field} given alone must be in the years ${SUPPORTED_YEARS}; got "${value}"`);
  }
  return day;
}

function defaultStartBefore(endDate: string): string {
  const start = addDays(loneDayOf('endDate', endDate), -CLIENT_PURCHASES_DEFAULT_DAYS);
  if (!isSupportedYear(start)) {
    throw new Error(
      `getClientPurchases endDate "${endDate}" gives a default start of ${start}, outside the years ${SUPPORTED_YEARS}; give startDate too`
    );
  }
  return start;
}

function inferredEnd(startDate: string, startDay: string, today: string): string {
  if (startDay < today) return today;
  if (startDate === startDay) return startDay;
  const nextDay = addDays(startDay, 1);
  if (startDate.startsWith(`${startDay}T24`)) {
    throw new Error(`getClientPurchases startDate "${startDate}" is the end of its day; give ${nextDay} instead`);
  }
  return dayStart(nextDay);
}

const OFFSET_FREE_TIME = /^[^T]*T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(?=\d)(\d*?)0*)?$/;

function sortableTimeOf(value: string): string | undefined {
  const match = OFFSET_FREE_TIME.exec(value);
  return match ? `${match[1]}.${match[2] ?? ''}` : undefined;
}

function isCertainlyInverted(startDate: string, endDate: string): boolean {
  const startDay = calendarDayOf('startDate', startDate);
  const endDay = calendarDayOf('endDate', endDate);
  if (startDay !== endDay) return startDay > endDay;
  const startTime = sortableTimeOf(startDate);
  const endTime = sortableTimeOf(endDate);
  return startTime !== undefined && endTime !== undefined && startTime > endTime;
}

function explicitPurchaseRange(startDate: string, endDate: string): { start: string; end: string } {
  if (isCertainlyInverted(startDate, endDate)) {
    throw new Error(`getClientPurchases startDate must not be after endDate; got "${startDate}" and "${endDate}"`);
  }
  return { start: startDate, end: endDate };
}

async function purchaseDateRange(
  options: GetClientPurchasesOptions,
  client: IMindbodyClient,
  cache: SimpleCache,
  now: Date
): Promise<{ start: string; end: string }> {
  const startDate = suppliedDate('startDate', options.startDate);
  const endDate = suppliedDate('endDate', options.endDate);
  if (startDate !== undefined && endDate !== undefined) return explicitPurchaseRange(startDate, endDate);
  if (endDate !== undefined) return { start: defaultStartBefore(endDate), end: endDate };
  const startDay = startDate === undefined ? undefined : loneDayOf('startDate', startDate);
  const defaults = await defaultDateRange(-CLIENT_PURCHASES_DEFAULT_DAYS, client, cache, now);
  if (startDay === undefined) return defaults;
  return { start: startDate, end: inferredEnd(startDate, startDay, defaults.end) };
}

export async function getClientPurchasesTool(
  clientId: string,
  options: GetClientPurchasesOptions = {},
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  now: Date = new Date()
) {
  if (!clientId || typeof clientId !== 'string') {
    throw new Error('getClientPurchases needs a clientId');
  }
  const { start, end } = await purchaseDateRange(options, client, cache, now);

  const params: Record<string, unknown> = {
    ClientId: clientId,
    StartDate: dayStart(start),
    EndDate: dayEnd(end),
  };
  if (options.saleId !== undefined) params.SaleId = options.saleId;

  const { items } = await fetchAllPages<ClientPurchaseRecord>(client, '/client/clientpurchases', params, 'Purchases');
  const saleTime = await saleStampConverter(items.map((r) => r.Sale?.SaleDateTime), client, cache);
  const purchases = items.map((r) => toPurchase(r, saleTime));
  return { purchases, totalPurchases: purchases.length };
}
