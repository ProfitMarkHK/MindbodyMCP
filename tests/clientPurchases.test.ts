import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { AxiosRequestConfig } from "axios";
import { SpecValidatingClient } from "./spec-validating-client.js";
import { getClientPurchasesTool } from "../src/tools/clientManagement.js";
import type { IMindbodyClient } from "../src/api/client.js";
import { SimpleCache } from "../src/cache/index.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));
const definitions = spec.definitions as Record<string, { properties: Record<string, unknown> }>;
const props = (name: string) => Object.keys(definitions[`Mindbody.PublicApi.Dto.Models.V6.${name}`].properties);

class RoutedClient implements IMindbodyClient {
  calls: Array<{ url: string; params: Record<string, unknown> }> = [];
  readonly cache = new SimpleCache(5);
  private readonly routes: Record<string, SpecValidatingClient>;

  constructor(fixtures: Record<string, unknown>) {
    this.routes = Object.fromEntries(
      Object.entries(fixtures).map(([url, fixture]) => [url, new SpecValidatingClient(spec, fixture)])
    );
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    this.calls.push({ url, params: config?.params ?? {} });
    const route = this.routes[url];
    if (!route) throw new Error(`unexpected GET ${url}`);
    return route.get<T>(url, config);
  }

  async post<T>(): Promise<T> {
    throw new Error("getClientPurchases must not write");
  }

  async request<T>(): Promise<T> {
    throw new Error("not used");
  }

  purchaseCalls() {
    return this.calls.filter((c) => c.url === "/client/clientpurchases");
  }
}

const page = (key: string, rows: unknown[]) => ({
  PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: rows.length, TotalResults: rows.length },
  [key]: rows,
});

const UTC_STAMP_FOR_1015_IN_LOS_ANGELES = "2026-10-28T17:15:00Z";

const SANDBOX_OVERRIDDEN_PRICE_SALE = {
  Description: "10 Class Card",
  AccountPayment: false,
  Price: 77,
  AmountPaid: 83.16,
  Discount: 0,
  Tax: 6.16,
  Returned: false,
  Quantity: 1,
  Sale: {
    Id: 100170630,
    SaleDateTime: UTC_STAMP_FOR_1015_IN_LOS_ANGELES,
    ClientId: "100000123",
    LocationId: 1,
    PurchasedItems: [
      {
        SaleDetailId: 5,
        Id: 1192,
        IsService: true,
        Description: "10 Class Card",
        ContractId: 0,
        UnitPrice: 77,
        Quantity: 1,
        DiscountPercent: 0,
        DiscountAmount: 0,
        TaxAmount: 6.16,
        TotalAmount: 83.16,
        Returned: false,
        ExpDate: "2027-10-28T00:00:00",
        ActiveDate: "2026-10-28T00:00:00",
      },
    ],
    Payments: [{ Id: 77001, Amount: 83.16, Method: 1, Type: "Cash", Notes: "", TransactionId: 555 }],
  },
};

const sites = (tz: string) => page("Sites", [{ Id: -99, Name: "Stub", TimeZone: tz }]);

const purchasesClient = (rows: unknown[], extra: Record<string, unknown> = {}) =>
  new RoutedClient({
    "/client/clientpurchases": page("Purchases", rows),
    "/site/sites": sites("America/Los_Angeles"),
    ...extra,
  });

describe("getClientPurchasesTool (issue #25)", () => {
  it("sends ClientId with explicit StartDate/EndDate and reads every page", async () => {
    const rows = Array.from({ length: 450 }, (_, i) => ({ ...SANDBOX_OVERRIDDEN_PRICE_SALE, Sale: { ...SANDBOX_OVERRIDDEN_PRICE_SALE.Sale, Id: i + 1 } }));
    const client = purchasesClient(rows);
    const result = await getClientPurchasesTool(
      "100000123",
      { startDate: "2026-10-01", endDate: "2026-10-31" },
      client,
      client.cache
    );

    expect(result.totalPurchases).toBe(450);
    expect(new Set(result.purchases.map((p) => p.sale?.id)).size).toBe(450);
    const calls = client.purchaseCalls();
    expect(calls.length).toBe(3);
    expect(calls[0].params).toMatchObject({
      ClientId: "100000123",
      StartDate: "2026-10-01T00:00:00",
      EndDate: "2026-10-31T23:59:59",
    });
    expect(client.calls.filter((c) => c.url === "/site/sites").length, "one site lookup, for the zone that converts the sale stamps").toBe(1);
  });

  it("D-11: converts the UTC time of day and keeps the sale date, as getSales does", async () => {
    const overnight = { ...SANDBOX_OVERRIDDEN_PRICE_SALE, Sale: { ...SANDBOX_OVERRIDDEN_PRICE_SALE.Sale, SaleDateTime: "2026-11-10T17:30:00Z" } };
    const client = purchasesClient([overnight], { "/site/sites": sites("Asia/Hong_Kong") });
    const result = await getClientPurchasesTool("c-1", { startDate: "2026-11-10", endDate: "2026-11-10" }, client, client.cache);
    expect(result.purchases[0].sale?.saleDateTime).toBe("2026-11-10T01:30:00");
  });

  it("leaves a null sale stamp empty among stamps it converts", async () => {
    const empty = { ...SANDBOX_OVERRIDDEN_PRICE_SALE, Sale: { ...SANDBOX_OVERRIDDEN_PRICE_SALE.Sale, Id: 2, SaleDateTime: null } };
    const client = purchasesClient([SANDBOX_OVERRIDDEN_PRICE_SALE, empty]);
    const result = await getClientPurchasesTool("c-1", {}, client, client.cache);
    expect(result.purchases.map((p) => p.sale?.saleDateTime)).toEqual(["2026-10-28T10:15:00", undefined]);
  });

  it("refuses to report sale times when the site timezone cannot be resolved", async () => {
    const client = new RoutedClient({ "/client/clientpurchases": page("Purchases", [SANDBOX_OVERRIDDEN_PRICE_SALE]) });
    const options = { startDate: "2026-10-01", endDate: "2026-10-31" };
    await expect(getClientPurchasesTool("c-1", options, client, client.cache)).rejects.toThrow("timezone");
  });

  it("defaults to 365 days back through the end of today in the site timezone (17:00Z on 31 Oct is already 1 Nov in Hong Kong)", async () => {
    const client = purchasesClient([], { "/site/sites": sites("Asia/Hong_Kong") });
    await getClientPurchasesTool("c-1", {}, client, client.cache, new Date("2026-10-31T17:00:00Z"));
    expect(client.purchaseCalls()[0].params).toMatchObject({
      StartDate: "2025-11-01T00:00:00",
      EndDate: "2026-11-01T23:59:59",
    });
  });

  it("a supplied startDate keeps the default endDate", async () => {
    const client = purchasesClient([], { "/site/sites": sites("America/Los_Angeles") });
    await getClientPurchasesTool("c-1", { startDate: "2026-10-28" }, client, client.cache, new Date("2026-11-01T05:00:00Z"));
    expect(client.purchaseCalls()[0].params).toMatchObject({
      StartDate: "2026-10-28T00:00:00",
      EndDate: "2026-10-31T23:59:59",
    });
  });

  it.each([
    ["a past date more than 365 days ago", "2024-06-15", "2023-06-16T00:00:00", "2024-06-15T23:59:59"],
    ["a recent past date", "2026-09-30", "2025-09-30T00:00:00", "2026-09-30T23:59:59"],
    ["the first day of a year", "2026-01-01", "2025-01-01T00:00:00", "2026-01-01T23:59:59"],
    ["the last day of a leap year", "2028-12-31", "2028-01-01T00:00:00", "2028-12-31T23:59:59"],
    ["the day after a leap day", "2028-03-01", "2027-03-02T00:00:00", "2028-03-01T23:59:59"],
    ["a late time on the last day of a month", "2026-10-31T23:30:00", "2025-10-31T00:00:00", "2026-10-31T23:30:00"],
    ["an early time on the first day of a month", "2026-11-01T00:30:00", "2025-11-01T00:00:00", "2026-11-01T00:30:00"],
  ])("a lone endDate starts 365 days before it: %s", async (_case, endDate, StartDate, EndDate) => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { endDate }, client, client.cache, new Date("2026-11-15T12:00:00Z"));
    expect(client.purchaseCalls()[0].params).toMatchObject({ StartDate, EndDate });
  });

  it.each(["2026-3-5", "yesterday"])("refuses a lone endDate it cannot count back from: %s", async (endDate) => {
    const client = purchasesClient([]);
    await expect(getClientPurchasesTool("c-1", { endDate }, client, client.cache)).rejects.toThrow("endDate must be YYYY-MM-DD");
    expect(client.calls.length).toBe(0);
  });

  it.each(["2025-02-29", "2026-13-01", "2026-04-31T23:30:00"])("refuses a lone endDate that is not a real calendar day: %s", async (endDate) => {
    const client = purchasesClient([]);
    await expect(getClientPurchasesTool("c-1", { endDate }, client, client.cache)).rejects.toThrow("a valid calendar date");
    expect(client.calls.length).toBe(0);
  });

  it.each([
    ["a future date ends on its own day", "2026-12-25", "2026-12-25T00:00:00", "2026-12-25T23:59:59"],
    ["a future timestamp ends at the following midnight", "2026-12-25T10:30:00", "2026-12-25T10:30:00", "2026-12-26T00:00:00"],
    ["a fractional second late today", "2026-10-31T23:59:59.500", "2026-10-31T23:59:59.500", "2026-11-01T00:00:00"],
    ["a fractional second late on a future day", "2026-12-31T23:59:59.500", "2026-12-31T23:59:59.500", "2027-01-01T00:00:00"],
    ["exactly 23:59:59 today", "2026-10-31T23:59:59", "2026-10-31T23:59:59", "2026-11-01T00:00:00"],
    ["exactly 23:59:59 on a future day", "2026-12-25T23:59:59", "2026-12-25T23:59:59", "2026-12-26T00:00:00"],
    ["a past timestamp still runs through today", "2026-10-30T23:59:59.500", "2026-10-30T23:59:59.500", "2026-10-31T23:59:59"],
    ["the last supported day", "2100-12-31T23:59:59", "2100-12-31T23:59:59", "2101-01-01T00:00:00"],
    ["tomorrow at the site, already today in UTC, ends on its own day", "2026-11-01", "2026-11-01T00:00:00", "2026-11-01T23:59:59"],
    ["today at the site ends today", "2026-10-31", "2026-10-31T00:00:00", "2026-10-31T23:59:59"],
    ["a past date still runs through today", "2024-06-15", "2024-06-15T00:00:00", "2026-10-31T23:59:59"],
  ])("a lone startDate never sends an inverted or empty range: %s", async (_case, startDate, StartDate, EndDate) => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { startDate }, client, client.cache, new Date("2026-11-01T05:00:00Z"));
    const { params } = client.purchaseCalls()[0];
    expect(params).toMatchObject({ StartDate, EndDate });
    expect(String(params.StartDate) < String(params.EndDate)).toBe(true);
  });

  it.each(["2025-02-29", "2026-13-01", "yesterday"])("refuses a lone startDate that is not a real calendar day: %s", async (startDate) => {
    const client = purchasesClient([]);
    await expect(getClientPurchasesTool("c-1", { startDate }, client, client.cache)).rejects.toThrow("a valid calendar date");
    expect(client.calls.length).toBe(0);
  });

  it.each([
    ["an impossible startDate", "2025-02-29", "2025-03-31", "startDate must be YYYY-MM-DD"],
    ["a startDate in month 13", "2026-13-01", "2027-01-31", "startDate must be YYYY-MM-DD"],
    ["an impossible endDate", "2025-02-01", "2025-02-29", "endDate must be YYYY-MM-DD"],
    ["an endDate in month 13", "2026-12-01", "2026-13-01", "endDate must be YYYY-MM-DD"],
    ["a start day after the end day", "2026-10-31", "2026-10-01", "startDate must not be after endDate"],
    ["a start time after the end time on one day", "2026-10-31T15:00:00", "2026-10-31T09:00:00", "startDate must not be after endDate"],
    ["a later start day with an unparseable time", "2026-11-02T99:00:00", "2026-11-01", "startDate must not be after endDate"],
    ["a later start day with an offset", "2026-11-02T09:00:00-08:00", "2026-11-01T09:00:00", "startDate must not be after endDate"],
    ["times that differ only past the millisecond", "2026-10-31T09:00:00.0002", "2026-10-31T09:00:00.0001", "startDate must not be after endDate"],
    ["fractions of different lengths", "2026-10-31T09:00:00.10001", "2026-10-31T09:00:00.1", "startDate must not be after endDate"],
    ["a fraction after a whole second", "2026-10-31T09:00:00.0001", "2026-10-31T09:00:00", "startDate must not be after endDate"],
  ])("refuses two dates that make no valid range: %s", async (_case, startDate, endDate, message) => {
    const client = purchasesClient([]);
    await expect(getClientPurchasesTool("c-1", { startDate, endDate }, client, client.cache)).rejects.toThrow(message);
    expect(client.calls.length).toBe(0);
  });

  it.each([
    ["one day", "2026-10-31", "2026-10-31", "2026-10-31T00:00:00", "2026-10-31T23:59:59"],
    ["a leap day", "2028-02-29", "2028-03-01", "2028-02-29T00:00:00", "2028-03-01T23:59:59"],
    ["two timestamps on one day", "2026-10-31T09:00:00", "2026-10-31T15:00:00", "2026-10-31T09:00:00", "2026-10-31T15:00:00"],
    ["a malformed time that ends like a later one", "2026-10-31TbadT15:00:00", "2026-10-31T09:00:00", "2026-10-31TbadT15:00:00", "2026-10-31T09:00:00"],
    ["one instant, written with and without seconds", "2026-10-31T09:00:00", "2026-10-31T09:00", "2026-10-31T09:00:00", "2026-10-31T09:00"],
    ["fractions in order", "2026-10-31T09:00:00.0001", "2026-10-31T09:00:00.0002", "2026-10-31T09:00:00.0001", "2026-10-31T09:00:00.0002"],
    ["one instant with and without a zero fraction", "2026-10-31T09:00:00.000", "2026-10-31T09:00:00", "2026-10-31T09:00:00.000", "2026-10-31T09:00:00"],
    ["one instant with trailing zeros", "2026-10-31T09:00:00.100", "2026-10-31T09:00:00.1", "2026-10-31T09:00:00.100", "2026-10-31T09:00:00.1"],
    ["a date, then a timestamp on that day", "2026-10-31", "2026-10-31T00:00:00", "2026-10-31T00:00:00", "2026-10-31T00:00:00"],
    ["a timestamp in the last second, then that date", "2026-10-31T23:59:59.500", "2026-10-31", "2026-10-31T23:59:59.500", "2026-10-31T23:59:59"],
    ["an offset on an earlier start day", "2026-10-31T23:30:00-08:00", "2026-11-01", "2026-10-31T23:30:00-08:00", "2026-11-01T23:59:59"],
    ["an offset on an earlier start day, then an early time", "2026-10-31T23:30:00-08:00", "2026-11-01T01:00:00", "2026-10-31T23:30:00-08:00", "2026-11-01T01:00:00"],
  ])("sends two dates that make a valid range unchanged: %s", async (_case, startDate, endDate, StartDate, EndDate) => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { startDate, endDate }, client, client.cache);
    expect(client.purchaseCalls()[0].params).toMatchObject({ StartDate, EndDate });
  });

  it.each([
    ["an offset on the start", "2026-10-31T23:30:00-08:00", "2026-10-31T23:00:00"],
    ["an offset on the end", "2026-10-31T09:00:00", "2026-10-31T10:00:00+08:00"],
    ["a Z on the start", "2026-10-31T15:00:00Z", "2026-10-31T09:00:00"],
    ["an unparseable start time", "2026-10-31T99:00:00", "2026-10-31T09:00:00"],
    ["an unparseable end time", "2026-10-31T09:00:00", "2026-10-31T08:60:00"],
  ])("sends two timestamps on one day unchanged when their order cannot be established: %s", async (_case, startDate, endDate) => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { startDate, endDate }, client, client.cache);
    expect(client.purchaseCalls()[0].params).toMatchObject({ StartDate: startDate, EndDate: endDate });
  });

  it.each([
    ["an offset", "2026-12-25T23:30:00-08:00"],
    ["an unparseable time", "2026-12-25T99:00:00"],
  ])("a lone future startDate with %s ends at the midnight after its day as written", async (_case, startDate) => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { startDate }, client, client.cache, new Date("2026-11-01T05:00:00Z"));
    expect(client.purchaseCalls()[0].params).toMatchObject({ StartDate: startDate, EndDate: "2026-12-26T00:00:00" });
  });

  it.each([
    ["bigint", 1n],
    ["number", 20261031],
    ["object", { toJSON: () => { throw new Error("serialized"); } }],
  ])("names the type of a date that is not a string without serializing it: %s", async (type, value) => {
    const client = purchasesClient([]);
    const options = { startDate: value as unknown as string };
    await expect(getClientPurchasesTool("c-1", options, client, client.cache)).rejects.toThrow(
      `getClientPurchases startDate must be YYYY-MM-DD or a timestamp that starts with one; got a value of type ${type}.`
    );
    expect(client.calls.length).toBe(0);
  });

  it.each([
    ["startDate", "0000-01-01"],
    ["startDate", "1899-12-31"],
    ["startDate", "2101-01-01"],
    ["startDate", "9999-12-31T10:00:00"],
    ["endDate", "0000-01-01"],
    ["endDate", "1899-12-31"],
    ["endDate", "2101-01-01"],
  ])("refuses a lone %s outside the supported years: %s", async (field, value) => {
    const client = purchasesClient([]);
    await expect(getClientPurchasesTool("c-1", { [field]: value }, client, client.cache)).rejects.toThrow("given alone must be in the years 1900 to 2100");
    expect(client.calls.length).toBe(0);
  });

  it("refuses a lone endDate whose default start falls before the supported years", async () => {
    const client = purchasesClient([]);
    await expect(getClientPurchasesTool("c-1", { endDate: "1900-12-31" }, client, client.cache)).rejects.toThrow("default start of 1899-12-31");
    expect(client.calls.length).toBe(0);
  });

  it("accepts the earliest lone endDate whose default start is supported", async () => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { endDate: "1901-01-01" }, client, client.cache);
    expect(client.purchaseCalls()[0].params).toMatchObject({ StartDate: "1900-01-01T00:00:00", EndDate: "1901-01-01T23:59:59" });
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
  ])("a date passed as %s is omitted", async (_case, omitted) => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { startDate: omitted, endDate: omitted }, client, client.cache, new Date("2026-10-31T12:00:00Z"));
    expect(client.purchaseCalls()[0].params).toMatchObject({ StartDate: "2025-10-31T00:00:00", EndDate: "2026-10-31T23:59:59" });
  });

  it.each([
    ["an end at noon", "2026-10-31T09:00:00", "2026-10-31T12:00:00", "2026-10-31T09:00:00", "2026-10-31T12:00:00"],
    ["years a lone date may not use", "1800-01-01", "9999-12-31", "1800-01-01T00:00:00", "9999-12-31T23:59:59"],
  ])("sends a supplied pair unchanged: %s", async (_case, startDate, endDate, StartDate, EndDate) => {
    const client = purchasesClient([]);
    await getClientPurchasesTool("c-1", { startDate, endDate }, client, client.cache);
    expect(client.purchaseCalls()[0].params).toMatchObject({ StartDate, EndDate });
  });

  it("refuses a lone startDate at T24:00:00 today, which would leave an empty range", async () => {
    const client = purchasesClient([]);
    const call = getClientPurchasesTool("c-1", { startDate: "2026-10-31T24:00:00" }, client, client.cache, new Date("2026-11-01T05:00:00Z"));
    await expect(call).rejects.toThrow("give 2026-11-01 instead");
    expect(client.purchaseCalls().length).toBe(0);
  });

  it("maps every listed field, including the nested sale items and payments", async () => {
    const client = purchasesClient([SANDBOX_OVERRIDDEN_PRICE_SALE]);
    const result = await getClientPurchasesTool("100000123", { startDate: "2026-10-28", endDate: "2026-10-28" }, client, client.cache);

    expect(result.purchases).toEqual([
      {
        description: "10 Class Card",
        price: 77,
        amountPaid: 83.16,
        discount: 0,
        tax: 6.16,
        returned: false,
        quantity: 1,
        accountPayment: false,
        sale: {
          id: 100170630,
          saleDateTime: "2026-10-28T10:15:00",
          locationId: 1,
          purchasedItems: [
            {
              id: 1192,
              isService: true,
              description: "10 Class Card",
              unitPrice: 77,
              quantity: 1,
              totalAmount: 83.16,
              returned: false,
              contractId: 0,
              expDate: "2027-10-28T00:00:00",
              activeDate: "2026-10-28T00:00:00",
            },
          ],
          payments: [{ id: 77001, amount: 83.16, method: 1, type: "Cash", transactionId: 555 }],
        },
      },
    ]);
  });

  it("invents no field: every output key exists on its spec model", async () => {
    const client = purchasesClient([SANDBOX_OVERRIDDEN_PRICE_SALE]);
    const [purchase] = (await getClientPurchasesTool("c-1", { startDate: "2026-10-28", endDate: "2026-10-28" }, client, client.cache)).purchases;
    const pascal = (k: string) => k[0].toUpperCase() + k.slice(1);
    const has = (model: string, obj: object) =>
      expect(Object.keys(obj).map(pascal).filter((k) => !props(model).includes(k))).toEqual([]);

    has("ClientPurchaseRecord", purchase);
    has("Sale", purchase.sale!);
    has("PurchasedItem", purchase.sale!.purchasedItems[0]);
    has("SalePayment", purchase.sale!.payments[0]);
  });

  it("surfaces AccountPayment: true as accountPayment: true", async () => {
    const accountPayment = { ...SANDBOX_OVERRIDDEN_PRICE_SALE, Description: "Account Payment", AccountPayment: true };
    const client = purchasesClient([SANDBOX_OVERRIDDEN_PRICE_SALE, accountPayment]);
    const result = await getClientPurchasesTool("c-1", { startDate: "2026-10-28", endDate: "2026-10-28" }, client, client.cache);
    expect(result.totalPurchases).toBe(2);
    expect(result.purchases[1]).toMatchObject({ description: "Account Payment", accountPayment: true });
  });

  it("saleId narrows the request to that sale and returns one record", async () => {
    const client = purchasesClient([SANDBOX_OVERRIDDEN_PRICE_SALE]);
    const result = await getClientPurchasesTool(
      "c-1",
      { startDate: "2026-10-28", endDate: "2026-10-28", saleId: 100170630 },
      client,
      client.cache
    );
    expect(client.purchaseCalls()[0].params).toMatchObject({ SaleId: 100170630 });
    expect(result.totalPurchases).toBe(1);
    expect(result.purchases[0].sale?.id).toBe(100170630);
  });

  it("an empty result returns no purchases after one call", async () => {
    const client = purchasesClient([]);
    const result = await getClientPurchasesTool("c-1", { startDate: "2026-10-28", endDate: "2026-10-28" }, client, client.cache);
    expect(result).toEqual({ purchases: [], totalPurchases: 0 });
    expect(client.purchaseCalls().length).toBe(1);
  });

  it("refuses an empty clientId before any request", async () => {
    const client = purchasesClient([]);
    await expect(getClientPurchasesTool("", {}, client, client.cache)).rejects.toThrow("clientId");
    expect(client.calls.length).toBe(0);
  });
});
