import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { ClientPurchaseRecord } from '../types/mindbody.js';
import { addDays, getDateOnly, wallClockMsIgnoringHostZone } from '../utils/dates.js';
import { isCalendarDate } from '../utils/siteLocalDateTime.js';
import { defaultDateRange, saleStampConverter } from '../utils/siteTime.js';

export const CLIENT_PURCHASES_DEFAULT_DAYS = 365;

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

function calendarDayOf(field: 'startDate' | 'endDate', value: string): string {
  const day = getDateOnly(value);
  if (!isCalendarDate(day)) {
    throw new Error(
      `getClientPurchases ${field} must be YYYY-MM-DD or a timestamp that starts with one, and a valid calendar date; got "${value}"`
    );
  }
  return day;
}

function defaultStartBefore(endDate: string): string {
  return addDays(calendarDayOf('endDate', endDate), -CLIENT_PURCHASES_DEFAULT_DAYS);
}

function explicitPurchaseRange(startDate: string, endDate: string): { start: string; end: string } {
  calendarDayOf('startDate', startDate);
  calendarDayOf('endDate', endDate);
  if (wallClockMsIgnoringHostZone(dayStart(startDate)) > wallClockMsIgnoringHostZone(dayEnd(endDate))) {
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
  if (options.startDate && options.endDate) return explicitPurchaseRange(options.startDate, options.endDate);
  if (options.endDate) return { start: defaultStartBefore(options.endDate), end: options.endDate };
  const startDay = options.startDate ? calendarDayOf('startDate', options.startDate) : undefined;
  const defaults = await defaultDateRange(-CLIENT_PURCHASES_DEFAULT_DAYS, client, cache, now);
  if (!startDay) return defaults;
  return { start: options.startDate, end: startDay > defaults.end ? startDay : defaults.end };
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
