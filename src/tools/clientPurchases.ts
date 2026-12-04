import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { ClientPurchaseRecord } from '../types/mindbody.js';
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
  let { startDate: start, endDate: end } = options;
  if (!start || !end) {
    const defaults = await defaultDateRange(-CLIENT_PURCHASES_DEFAULT_DAYS, client, cache, now);
    start = start || defaults.start;
    end = end || defaults.end;
  }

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
