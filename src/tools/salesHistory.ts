import { DEFAULT_PAGE_SIZE, LONG_READ_PAGES_AHEAD, fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { Sale } from '../types/mindbody.js';
import { explicitDateRange } from '../utils/dates.js';
import { resolveReadTimeZone, saleStampConverter, siteDateString } from '../utils/siteTime.js';

export interface GetSalesOptions {
  startDate?: string;
  endDate?: string;
  productsOnly?: boolean;
  salesRepIds?: number[];
  clientIds?: string[];
  matchAppointments?: boolean;
  summaryOnly?: boolean;
}

export interface ClientSpendSummary {
  clientId: string;
  saleCount: number;
  serviceTotal: number;
  productTotal: number;
  accountTopUpTotal: number;
}

export interface StaffSalesSummary {
  staffId: number;
  staffName: string;
  saleCount: number;
  productItemCount: number;
  productTotal: number;
}

export const APPOINTMENT_MATCH_NOTE =
  'Best-effort: each product sale is credited to the staff on every appointment the same client had ' +
  'on the same site-local day. Appointments carry no sales data, so this is a correlation, not a record; ' +
  'bySalesRep (SalesRepId) is what Mindbody credits.';

async function salesDateRange(
  startDate: string | undefined,
  endDate: string | undefined,
  client: IMindbodyClient,
  cache: SimpleCache,
  now: Date
): Promise<{ start: string; end: string }> {
  const explicit = explicitDateRange(startDate, endDate);
  if (explicit) return explicit;
  const today = siteDateString(now, await resolveReadTimeZone(client, cache));
  return { start: `${today.slice(0, 8)}01`, end: today };
}

function soldProductLines(sale: ReturnType<typeof mapSale>) {
  return sale.items.filter((i) => i.isService === false && !i.returned);
}

const isTipLineMatchedByDescription = (i: NonNullable<Sale['PurchasedItems']>[number]) =>
  i.IsService === false && i.Description?.trim().toLowerCase() === 'tip';

const isAccountTopUp = (description: string | undefined) =>
  description?.trim().toLowerCase() === 'account balance adjustment';

function mapSale(s: Sale, saleTime: (stamp: string | undefined) => string | undefined) {
  return {
    id: s.Id,
    saleDateTime: saleTime(s.SaleDateTime),
    salesRepId: s.SalesRepId,
    clientId: s.ClientId,
    locationId: s.LocationId,
    items: (s.PurchasedItems ?? []).filter((i) => !isTipLineMatchedByDescription(i)).map((i) => ({
      id: i.Id,
      description: i.Description,
      isService: i.IsService,
      categoryId: i.CategoryId,
      contractId: i.ContractId || undefined,
      isAccountTopUp: isAccountTopUp(i.Description) || undefined,
      unitPrice: i.UnitPrice,
      quantity: i.Quantity,
      totalAmount: i.TotalAmount,
      returned: i.Returned,
    })),
    payments: (s.Payments ?? []).map((p) => ({ id: p.Id, amount: p.Amount, method: p.Method, type: p.Type })),
  };
}

type MappedSale = ReturnType<typeof mapSale>;

function roundToCents(amount: number): number {
  return Math.round(amount * 100) / 100;
}

const SITE_LOCAL_DAY = /^\d{4}-\d{2}-\d{2}$/;

function assertSaleId(saleId: number): void {
  if (!Number.isInteger(saleId) || saleId <= 0) {
    throw new Error(`saleId must be a positive integer, got ${JSON.stringify(saleId)}`);
  }
}

function assertSiteLocalDay(date: string): void {
  const parsed = SITE_LOCAL_DAY.test(date) ? new Date(`${date}T00:00:00Z`) : undefined;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`date must be a site-local YYYY-MM-DD day, got ${JSON.stringify(date)}`);
  }
}

function clientDayKey(clientId: string, siteLocalDateTime: string): string {
  return `${clientId}|${siteLocalDateTime.slice(0, 10)}`;
}

function summarise(
  sales: MappedSale[],
  staffFor: (sale: MappedSale) => number[],
  names: ReadonlyMap<number, string>
): StaffSalesSummary[] {
  const byStaff = new Map<number, StaffSalesSummary>();
  for (const sale of sales) {
    const lines = soldProductLines(sale);
    for (const staffId of staffFor(sale)) {
      const row = byStaff.get(staffId) ?? {
        staffId,
        staffName: names.get(staffId) ?? String(staffId),
        saleCount: 0,
        productItemCount: 0,
        productTotal: 0,
      };
      row.saleCount += 1;
      row.productItemCount += lines.reduce((n, i) => n + (i.quantity ?? 1), 0);
      row.productTotal = roundToCents(row.productTotal + lines.reduce((n, i) => n + (i.totalAmount ?? 0), 0));
      byStaff.set(staffId, row);
    }
  }
  return [...byStaff.values()].sort((a, b) => b.productTotal - a.productTotal || a.staffId - b.staffId);
}

function lineTotal(items: MappedSale['items'], keep: (item: MappedSale['items'][number]) => boolean): number {
  return items.filter((i) => !i.returned && keep(i)).reduce((sum, i) => sum + (i.totalAmount ?? 0), 0);
}

function summariseClients(sales: MappedSale[]): ClientSpendSummary[] {
  const byClient = new Map<string, ClientSpendSummary>();
  for (const { clientId, items } of sales) {
    if (clientId === undefined || clientId === null) continue;
    const key = String(clientId);
    const row = byClient.get(key) ?? { clientId: key, saleCount: 0, serviceTotal: 0, productTotal: 0, accountTopUpTotal: 0 };
    row.saleCount += 1;
    row.serviceTotal = roundToCents(row.serviceTotal + lineTotal(items, (i) => i.isService === true && !i.isAccountTopUp));
    row.productTotal = roundToCents(row.productTotal + lineTotal(items, (i) => i.isService === false && !i.isAccountTopUp));
    row.accountTopUpTotal = roundToCents(row.accountTopUpTotal + lineTotal(items, (i) => i.isAccountTopUp === true));
    byClient.set(key, row);
  }
  return [...byClient.values()].sort((a, b) => b.serviceTotal - a.serviceTotal || b.productTotal - a.productTotal);
}

function repFilterSet(ids?: number[]): Set<number> | undefined {
  return ids?.length ? new Set(ids) : undefined;
}

function clientFilterSet(ids?: string[]): Set<string> | undefined {
  return ids?.length ? new Set(ids.map(String)) : undefined;
}

function saleMatchesRep(sale: MappedSale, repFilter?: Set<number>): boolean {
  return !repFilter || (sale.salesRepId !== undefined && repFilter.has(sale.salesRepId));
}

function saleMatchesClient(sale: MappedSale, clientFilter?: Set<string>): boolean {
  return !clientFilter || (sale.clientId !== undefined && clientFilter.has(String(sale.clientId)));
}

function withSoldItemsOnly(sales: MappedSale[]): MappedSale[] {
  return sales
    .map((s) => ({ ...s, items: s.items.filter((i) => i.isService === false) }))
    .filter((s) => s.items.length > 0);
}

function mappedSales(
  rows: Sale[],
  saleTime: (stamp: string | undefined) => string | undefined,
  options: GetSalesOptions
): MappedSale[] {
  const repFilter = repFilterSet(options.salesRepIds);
  const clientFilter = clientFilterSet(options.clientIds);
  const sales = rows
    .map((s) => mapSale(s, saleTime))
    .filter((s, i) => s.items.length > 0 || (rows[i].PurchasedItems ?? []).length === 0)
    .filter((s) => saleMatchesRep(s, repFilter))
    .filter((s) => saleMatchesClient(s, clientFilter));
  return options.productsOnly ? withSoldItemsOnly(sales) : sales;
}

function addToSet<T>(map: Map<string, Set<T>>, key: string, value: T): void {
  const set = map.get(key) ?? new Set<T>();
  set.add(value);
  map.set(key, set);
}

function recordAppointmentStaff(map: Map<string, Set<number>>, apt: any): void {
  const staffId = apt.StaffId ?? apt.Staff?.Id;
  if (!apt.ClientId || staffId === undefined || !apt.StartDateTime) return;
  addToSet(map, clientDayKey(apt.ClientId, String(apt.StartDateTime)), staffId);
}

function staffByClientDay(appointments: any[]): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const apt of appointments) recordAppointmentStaff(map, apt);
  return map;
}

function appointmentStaffFor(sale: MappedSale, staffDays: Map<string, Set<number>>): number[] {
  if (!sale.clientId || !sale.saleDateTime) return [];
  return [...(staffDays.get(clientDayKey(sale.clientId, sale.saleDateTime)) ?? [])];
}

interface StaffNameRow {
  Id?: number;
  Name?: string;
  DisplayName?: string;
  FirstName?: string;
  LastName?: string;
}

async function salesStaffNames(client: IMindbodyClient, cache: SimpleCache): Promise<ReadonlyMap<number, string>> {
  const cached = cache.get<ReadonlyMap<number, string>>('sales-staff-names');
  if (cached) return cached;
  const names = new Map<number, string>();
  try {
    const { items } = await fetchAllPages<StaffNameRow>(client, '/staff/staff', {}, 'StaffMembers');
    for (const row of items) {
      const name = row.Name || row.DisplayName || [row.FirstName, row.LastName].filter(Boolean).join(' ').trim();
      if (name) names.set(Number(row.Id), name);
    }
  } catch {
    return names;
  }
  cache.set('sales-staff-names', names, 60);
  return names;
}

export async function getSalesTool(
  options: GetSalesOptions = {},
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  now: Date = new Date()
) {
  const { start, end } = await salesDateRange(options.startDate, options.endDate, client, cache, now);

  const { items: rows } = await fetchAllPages<Sale>(
    client,
    '/sale/sales',
    { StartSaleDateTime: `${start}T00:00:00`, EndSaleDateTime: `${end}T23:59:59` },
    'Sales',
    DEFAULT_PAGE_SIZE,
    { ignoreTotalResults: true, pagesAhead: LONG_READ_PAGES_AHEAD }
  );

  const saleTime = await saleStampConverter(rows.map((s) => s.SaleDateTime), client, cache);
  const sales = mappedSales(rows, saleTime, options);

  const names = await salesStaffNames(client, cache);
  const bySalesRep = summarise(
    sales,
    (s) => (s.salesRepId === undefined || s.salesRepId === null ? [] : [s.salesRepId]),
    names
  ).map(({ staffId, ...rest }) => ({ salesRepId: staffId, ...rest }));

  const detail = options.summaryOnly ? { byClient: summariseClients(sales) } : { sales };
  const result = { startDate: start, endDate: end, ...detail, totalSales: sales.length, bySalesRep };
  if (!options.matchAppointments) return result;

  const { items: appointments } = await fetchAllPages<any>(
    client,
    '/appointment/staffappointments',
    { StartDate: start, EndDate: end },
    'Appointments',
    DEFAULT_PAGE_SIZE,
    { pagesAhead: LONG_READ_PAGES_AHEAD }
  );
  const staffDays = staffByClientDay(appointments);
  const productSales = sales.filter((s) => soldProductLines(s).length > 0);
  const staffFor = (s: MappedSale) => appointmentStaffFor(s, staffDays);

  return {
    ...result,
    byAppointmentStaff: summarise(productSales, staffFor, names),
    unmatchedProductSales: productSales.filter((s) => staffFor(s).length === 0).length,
    appointmentMatchNote: APPOINTMENT_MATCH_NOTE,
  };
}

export async function getSaleTool(
  saleId: number,
  date: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
) {
  assertSaleId(saleId);
  assertSiteLocalDay(date);

  const { items } = await fetchAllPages<Sale>(
    client,
    '/sale/sales',
    { SaleId: saleId, StartSaleDateTime: `${date}T00:00:00`, EndSaleDateTime: `${date}T23:59:59` },
    'Sales',
    DEFAULT_PAGE_SIZE,
    { ignoreTotalResults: true }
  );

  const matches = items.filter((s) => s.Id === saleId);
  if (matches.length === 0) {
    throw new Error(
      `No sale ${saleId} on ${date} (site-local sale date). Check the id and the day.`
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `GET /sale/sales returned ${matches.length} rows for SaleId ${saleId} on ${date}; refusing ambiguous data`
    );
  }

  const sale = matches[0];
  const saleDate = sale.SaleDateTime ? sale.SaleDateTime.slice(0, 10) : undefined;
  if (saleDate !== undefined && saleDate !== date) {
    throw new Error(
      `GET /sale/sales returned sale ${saleId} dated ${saleDate} for the requested day ${date}; refusing mismatched data`
    );
  }
  const saleTime = await saleStampConverter([sale.SaleDateTime], client, cache);
  return {
    sale: {
      id: sale.Id,
      saleDateTime: saleTime(sale.SaleDateTime),
      salesRepId: sale.SalesRepId,
      clientId: sale.ClientId,
      locationId: sale.LocationId,
      purchasedItems: sale.PurchasedItems ?? [],
      payments: sale.Payments ?? [],
    },
  };
}
