import { describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { AxiosRequestConfig } from "axios";
import { SpecValidatingClient } from "./spec-validating-client.js";
import { getSaleTool, getSalesTool, APPOINTMENT_MATCH_NOTE } from "../src/tools/salesHistory.js";
import type { IMindbodyClient } from "../src/api/client.js";
import { SimpleCache, runWithCacheScope } from "../src/cache/index.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));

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
    throw new Error("getSales must not write");
  }

  async request<T>(): Promise<T> {
    throw new Error("not used");
  }

  urls(): string[] {
    return this.calls.map((c) => c.url);
  }
}

const page = (key: string, rows: unknown[]) => ({
  PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: rows.length, TotalResults: rows.length },
  [key]: rows,
});

const STAFF = page("StaffMembers", [
  { Id: 7, FirstName: "Lena", LastName: "Ko" },
  { Id: 8, FirstName: "Ana", LastName: "Ruiz" },
]);

const product = (id: number, total: number, extra: Record<string, unknown> = {}) => ({
  Id: id, IsService: false, Description: `Product ${id}`, UnitPrice: total, Quantity: 1, TotalAmount: total, Returned: false, ...extra,
});
const service = (id: number, total: number) => ({
  Id: id, IsService: true, Description: `Service ${id}`, UnitPrice: total, Quantity: 1, TotalAmount: total, Returned: false,
});

const REP_7_TWO_PRODUCTS_A_SERVICE_AND_A_RETURNED_PRODUCT = 1;
const REP_8_SERVICE_ONLY = 2;
const NO_REP_PRODUCT_ONLY_APPOINTMENT_MATCH_CAN_ATTRIBUTE = 3;

const SALES_WITH_UNCONVERTED_STAMPS_NO_Z = [
  { Id: REP_7_TWO_PRODUCTS_A_SERVICE_AND_A_RETURNED_PRODUCT, SaleDateTime: "2026-11-03T10:15:00", SalesRepId: 7, ClientId: "c1", LocationId: 1,
    PurchasedItems: [product(101, 40, { Quantity: 2 }), service(201, 90), product(102, 25, { Returned: true })],
    Payments: [{ Id: 9, Amount: 155, Method: 1, Type: "Cash" }] },
  { Id: REP_8_SERVICE_ONLY, SaleDateTime: "2026-11-04T12:00:00", SalesRepId: 8, ClientId: "c2", LocationId: 1,
    PurchasedItems: [service(202, 60)], Payments: [] },
  { Id: NO_REP_PRODUCT_ONLY_APPOINTMENT_MATCH_CAN_ATTRIBUTE, SaleDateTime: "2026-11-05T16:30:00", ClientId: "c3", LocationId: 1,
    PurchasedItems: [product(103, 18.5)], Payments: [] },
];

const salesClient = (extra: Record<string, unknown> = {}) =>
  new RoutedClient({ "/sale/sales": page("Sales", SALES_WITH_UNCONVERTED_STAMPS_NO_Z), "/staff/staff": STAFF, ...extra });

const run = (client: RoutedClient, options = {}) =>
  getSalesTool({ startDate: "2026-11-01", endDate: "2026-11-11", ...options }, client, client.cache);

describe("getSalesTool", () => {
  it("reads every page of /sale/sales over the full site-local day range, read-only", async () => {
    const rows = Array.from({ length: 450 }, (_, i) => ({ Id: i + 1, SaleDateTime: "2026-11-02T09:00:00", SalesRepId: 7, ClientId: "c1", PurchasedItems: [], Payments: [] }));
    const client = new RoutedClient({ "/sale/sales": page("Sales", rows), "/staff/staff": STAFF });
    const result = await run(client);

    expect(result.totalSales).toBe(450);
    expect(new Set(result.sales.map((s) => s.id)).size).toBe(450);
    const saleCalls = client.calls.filter((c) => c.url === "/sale/sales");
    expect(saleCalls.length).toBe(3);
    expect(saleCalls[0].params).toMatchObject({ StartSaleDateTime: "2026-11-01T00:00:00", EndSaleDateTime: "2026-11-11T23:59:59" });
    expect(client.urls().filter((u) => u === "/staff/staff").length, "staff names are one request").toBe(1);
    expect(client.urls(), "explicit dates need no site lookup").not.toContain("/site/sites");
  });

  it("maps sales to camelCase and groups product sales by credited rep", async () => {
    const result = await run(salesClient());

    expect(result.sales[0]).toEqual({
      id: 1, saleDateTime: "2026-11-03T10:15:00", salesRepId: 7, clientId: "c1", locationId: 1,
      items: [
        { id: 101, description: "Product 101", isService: false, categoryId: undefined, unitPrice: 40, quantity: 2, totalAmount: 40, returned: false },
        { id: 201, description: "Service 201", isService: true, categoryId: undefined, unitPrice: 90, quantity: 1, totalAmount: 90, returned: false },
        { id: 102, description: "Product 102", isService: false, categoryId: undefined, unitPrice: 25, quantity: 1, totalAmount: 25, returned: true },
      ],
      payments: [{ id: 9, amount: 155, method: 1, type: "Cash" }],
    });
    expect(result.bySalesRep).toEqual([
      { salesRepId: 7, staffName: "Lena Ko", saleCount: 1, productItemCount: 2, productTotal: 40 },
      { salesRepId: 8, staffName: "Ana Ruiz", saleCount: 1, productItemCount: 0, productTotal: 0 },
    ]);
    expect("byAppointmentStaff" in result).toBe(false);
    expect(result.startDate).toBe("2026-11-01");
  });

  it("names staff by the first non-empty of Name, DisplayName and first plus last name, exactly as sent", async () => {
    const reps = [7, 8, 9, 10, 11];
    const staff = page("StaffMembers", [
      { Id: 7, Name: " Lena K ", DisplayName: "Lena", FirstName: "Lena", LastName: "Ko" },
      { Id: 8, Name: " ", DisplayName: "Ana" },
      { Id: 9, Name: "", DisplayName: "Mia ", FirstName: "Mia", LastName: "Wu" },
      { Id: 10, FirstName: "Eve", LastName: "Ng" },
      { Id: 11 },
    ]);
    const sales = page("Sales", reps.map((rep) => ({ Id: rep, SaleDateTime: "2026-11-03T10:15:00", SalesRepId: rep, ClientId: "c1", PurchasedItems: [], Payments: [] })));
    const result = await run(salesClient({ "/sale/sales": sales, "/staff/staff": staff }));
    expect(result.bySalesRep.map((r) => r.staffName)).toEqual([" Lena K ", " ", "Mia ", "Eve Ng", "11"]);
  });

  it("falls back to staff ids without logging when the staff read fails, and reads staff again next time", async () => {
    const client = new RoutedClient({ "/sale/sales": page("Sales", SALES_WITH_UNCONVERTED_STAMPS_NO_Z) });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await run(client);
      expect(result.bySalesRep.map((r) => r.staffName)).toEqual(["7", "8"]);
      await run(client);
      expect(client.urls().filter((u) => u === "/staff/staff")).toHaveLength(2);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("caches staff names per Mindbody principal", async () => {
    const client = salesClient();
    for (const principal of ["staff-1", "staff-1", "staff-2"]) {
      await runWithCacheScope({ siteId: "-99", principal }, () => run(client));
    }
    expect(client.urls().filter((u) => u === "/staff/staff")).toHaveLength(2);
  });

  it("summaryOnly replaces the sales with client totals that keep account top-ups apart", async () => {
    const topUp = { ...service(90, 5000), Description: "Account Balance Adjustment" };
    const sales = page("Sales", [
      { Id: 1, SaleDateTime: "2026-10-05T04:00:00", ClientId: "A", PurchasedItems: [topUp, service(1, 500)], Payments: [] },
      { Id: 2, SaleDateTime: "2026-10-06T04:00:00", ClientId: "B", PurchasedItems: [service(2, 900), product(3, 40), product(4, 70, { Returned: true })], Payments: [] },
    ]);
    const result: any = await run(salesClient({ "/sale/sales": sales }), { summaryOnly: true });
    expect(result.sales).toBeUndefined();
    expect(result.totalSales).toBe(2);
    expect(result.byClient).toEqual([
      { clientId: "B", saleCount: 1, serviceTotal: 900, productTotal: 40, accountTopUpTotal: 0 },
      { clientId: "A", saleCount: 1, serviceTotal: 500, productTotal: 0, accountTopUpTotal: 5000 },
    ]);
  });

  it("marks a contract instalment and an account top-up on the item", async () => {
    const instalment = { ...service(5, 400), ContractId: 77 };
    const topUp = { ...service(6, 100), Description: "Account Balance Adjustment" };
    const sales = page("Sales", [{ Id: 1, SaleDateTime: "2026-10-05T04:00:00", ClientId: "A", PurchasedItems: [instalment, topUp], Payments: [] }]);
    const result: any = await run(salesClient({ "/sale/sales": sales }));
    expect(result.sales[0].items.map((i: any) => [i.contractId, i.isAccountTopUp])).toEqual([[77, undefined], [undefined, true]]);
  });

  it("productsOnly keeps only IsService false items and drops sales left empty", async () => {
    const result = await run(salesClient(), { productsOnly: true });

    expect(result.sales.map((s) => s.id)).toEqual([1, 3]);
    expect(result.sales[0].items.map((i) => i.id)).toEqual([101, 102]);
    expect(result.bySalesRep.map((r) => r.salesRepId)).toEqual([7]);
  });

  it("drops tip lines everywhere, and sales that were only a tip", async () => {
    const tip = (amount: number) => product(10, amount, { Description: "Tip", CategoryId: 21 });
    const rows = [
      { Id: 4, SaleDateTime: "2026-11-06T10:00:00", SalesRepId: 7, ClientId: "c4", LocationId: 1,
        PurchasedItems: [product(104, 30), tip(50)], Payments: [] },
      { Id: 5, SaleDateTime: "2026-11-06T11:00:00", SalesRepId: 8, ClientId: "c5", LocationId: 1,
        PurchasedItems: [tip(200)], Payments: [] },
    ];
    const client = new RoutedClient({ "/sale/sales": page("Sales", rows), "/staff/staff": STAFF });
    const result = await run(client);

    expect(result.sales.map((s) => s.id)).toEqual([4]);
    expect(result.sales[0].items.map((i) => i.id)).toEqual([104]);
    expect(result.bySalesRep).toEqual([
      { salesRepId: 7, staffName: "Lena Ko", saleCount: 1, productItemCount: 1, productTotal: 30 },
    ]);
  });

  it("filters by salesRepIds and clientIds client-side", async () => {
    expect((await run(salesClient(), { salesRepIds: [8] })).sales.map((s) => s.id)).toEqual([2]);
    expect((await run(salesClient(), { clientIds: ["c3", "c1"] })).sales.map((s) => s.id)).toEqual([1, 3]);
  });

  it("matchAppointments credits product sales to same-client same-day appointment staff", async () => {
    const SAME_CLIENT_OTHER_DAY_NO_MATCH = 52;
    const OTHER_CLIENT_SALE_DAY_NO_MATCH = 53;
    const appointments = page("Appointments", [
      { Id: 50, ClientId: "c3", StaffId: 8, StartDateTime: "2026-11-05T14:00:00", Status: "Completed" },
      { Id: 51, ClientId: "c3", StaffId: 7, StartDateTime: "2026-11-05T09:00:00", Status: "Completed" },
      { Id: SAME_CLIENT_OTHER_DAY_NO_MATCH, ClientId: "c1", StaffId: 8, StartDateTime: "2026-11-02T09:00:00", Status: "Completed" },
      { Id: OTHER_CLIENT_SALE_DAY_NO_MATCH, ClientId: "c9", StaffId: 8, StartDateTime: "2026-11-03T09:00:00", Status: "Completed" },
    ]);
    const client = salesClient({ "/appointment/staffappointments": appointments });
    const result = await run(client, { matchAppointments: true });

    expect(result.byAppointmentStaff).toEqual([
      { staffId: 7, staffName: "Lena Ko", saleCount: 1, productItemCount: 1, productTotal: 18.5 },
      { staffId: 8, staffName: "Ana Ruiz", saleCount: 1, productItemCount: 1, productTotal: 18.5 },
    ]);
    expect(result.unmatchedProductSales, "sale 1 has products but no same-day appointment; sale 2 has no products").toBe(1);
    expect(result.appointmentMatchNote).toBe(APPOINTMENT_MATCH_NOTE);
    expect(client.calls.find((c) => c.url === "/appointment/staffappointments")?.params).toMatchObject({
      StartDate: "2026-11-01", EndDate: "2026-11-11",
    });
  });

  describe("sale stamps (D-11): the site-local sale date joined to a UTC time of day", () => {
    const sites = (tz: string) => page("Sites", [{ Id: -99, Name: "Stub", TimeZone: tz }]);
    const stamped = (stamp: string) => ({
      Id: 1, SaleDateTime: stamp, SalesRepId: 7, ClientId: "c1", LocationId: 1,
      PurchasedItems: [product(101, 40)], Payments: [],
    });
    const convert = async (tz: string, stamp: string) => {
      const client = new RoutedClient({ "/sale/sales": page("Sales", [stamped(stamp)]), "/staff/staff": STAFF, "/site/sites": sites(tz) });
      return (await run(client)).sales[0].saleDateTime;
    };

    it("reads the time of day as UTC: 07:25Z is 3:25 PM at UTC+8", async () => {
      expect(await convert("Asia/Hong_Kong", "2026-11-10T07:25:00Z")).toBe("2026-11-10T15:25:00");
    });

    it("keeps the date of an overnight sale east of UTC", async () => {
      expect(await convert("Asia/Hong_Kong", "2026-11-10T17:30:00Z")).toBe("2026-11-10T01:30:00");
    });

    it("keeps the date of an evening sale west of UTC", async () => {
      expect(await convert("America/Los_Angeles", "2026-11-05T03:00:00Z")).toBe("2026-11-05T19:00:00");
    });

    it("uses the offset in force when the sale happened, across a DST change", async () => {
      expect(await convert("America/Los_Angeles", "2026-03-08T03:00:00Z"), "at 03:00Z on 8 March Los Angeles was still on PST (20:00 PDT would be 03:00Z on the 9th)").toBe("2026-03-08T20:00:00");
    });

    it("applies the offset of the previous UTC day's moment, east of UTC across a DST change", async () => {
      expect(await convert("Australia/Sydney", "2026-10-04T14:30:00Z"), "Sydney springs forward at 02:00 on 4 October, so 00:30 that day is still UTC+10").toBe("2026-10-04T00:30:00");
    });

    it("takes the earlier instant when a 25-hour day fits the time of day twice", async () => {
      expect(await convert("America/Los_Angeles", "2026-11-01T07:30:00Z"), "west of UTC: 00:30 and 23:30 on 1 November in Los Angeles both read 07:30Z").toBe("2026-11-01T00:30:00");
      expect(await convert("Europe/London", "2026-10-25T23:30:00Z"), "east of UTC: 00:30 and 23:30 on 25 October in London both read 23:30Z").toBe("2026-10-25T00:30:00");
    });

    it("keeps the date when the stamped time of day does not occur on a 23-hour day", async () => {
      expect(await convert("America/Havana", "2026-03-08T04:30:00Z"), "Havana springs forward at midnight, so 8 March there runs from 05:00Z to 04:00Z the next day").toBe("2026-03-08T23:30:00");
    });

    it("leaves a null stamp empty among stamps it converts", async () => {
      const rows = [stamped("2026-11-10T07:25:00Z"), { ...stamped(""), Id: 2, SaleDateTime: null }];
      const client = new RoutedClient({ "/sale/sales": page("Sales", rows), "/staff/staff": STAFF, "/site/sites": sites("Asia/Hong_Kong") });
      expect((await run(client)).sales.map((s) => s.saleDateTime)).toEqual(["2026-11-10T15:25:00", undefined]);
    });

    describe("with MINDBODY_SITE_TIMEZONE set", () => {
      const withOverride = async (override: string, recordZone: string) => {
        const previous = process.env.MINDBODY_SITE_TIMEZONE;
        process.env.MINDBODY_SITE_TIMEZONE = override;
        try {
          return await convert(recordZone, "2026-11-10T07:25:00Z");
        } finally {
          if (previous === undefined) delete process.env.MINDBODY_SITE_TIMEZONE;
          else process.env.MINDBODY_SITE_TIMEZONE = previous;
        }
      };

      it("uses it when the site record has no usable zone", async () => {
        expect(await withOverride("Asia/Hong_Kong", "")).toBe("2026-11-10T15:25:00");
      });

      it("keeps the record's zone when the two disagree, as other reads do", async () => {
        expect(await withOverride("America/Los_Angeles", "Asia/Hong_Kong")).toBe("2026-11-10T15:25:00");
      });
    });

    it("pins issue #100's hybrid contract: site date, UTC time of day and same-day appointment match", async () => {
      const siteDateWithUtcTimeOfDay = "2026-11-05T17:30:00Z";
      const client = new RoutedClient({
        "/sale/sales": page("Sales", [stamped(siteDateWithUtcTimeOfDay)]),
        "/staff/staff": STAFF,
        "/site/sites": sites("Asia/Hong_Kong"),
        "/appointment/staffappointments": page("Appointments", [
          { Id: 60, ClientId: "c1", StaffId: 8, StartDateTime: "2026-11-05T14:00:00", Status: "Completed" },
        ]),
      });
      const result = await run(client, {
        startDate: "2026-11-05",
        endDate: "2026-11-05",
        matchAppointments: true,
      });

      expect(result.sales[0].saleDateTime).toBe("2026-11-05T01:30:00");
      expect(client.calls.find((c) => c.url === "/sale/sales")?.params).toMatchObject({
        StartSaleDateTime: "2026-11-05T00:00:00",
        EndSaleDateTime: "2026-11-05T23:59:59",
      });
      expect(result.byAppointmentStaff?.map((r) => r.staffId)).toEqual([8]);
    });

    it("refuses to report times when the site timezone cannot be resolved", async () => {
      const client = new RoutedClient({ "/sale/sales": page("Sales", [stamped("2026-11-10T07:25:00Z")]), "/staff/staff": STAFF });
      await expect(run(client)).rejects.toThrow("timezone");
    });
  });

  describe("default range is month-to-date in the site timezone", () => {
    const sites = (tz: string) => page("Sites", [{ Id: -99, Name: "Stub", TimeZone: tz }]);
    const at = async (tz: string, iso: string) => {
      const client = salesClient({ "/site/sites": sites(tz) });
      const result = await getSalesTool({}, client, client.cache, new Date(iso));
      return [result.startDate, result.endDate];
    };

    it("still October in Los Angeles at 05:00Z on 1 November", async () => {
      expect(await at("America/Los_Angeles", "2026-11-01T05:00:00Z")).toEqual(["2026-10-01", "2026-10-31"]);
    });

    it("already November in Hong Kong at 17:00Z on 31 October", async () => {
      expect(await at("Asia/Hong_Kong", "2026-10-31T17:00:00Z")).toEqual(["2026-11-01", "2026-11-01"]);
    });

    it("B143: a lone startDate or endDate covers that one day", async () => {
      const client = salesClient({ "/site/sites": sites("Asia/Hong_Kong") });
      const result = await getSalesTool({ startDate: "2026-09-15" }, client, client.cache, new Date("2026-11-11T03:00:00Z"));
      expect([result.startDate, result.endDate]).toEqual(["2026-09-15", "2026-09-15"]);
      const endOnly = await getSalesTool({ endDate: "2026-09-30" }, client, client.cache, new Date("2026-11-11T03:00:00Z"));
      expect([endOnly.startDate, endOnly.endDate]).toEqual(["2026-09-30", "2026-09-30"]);
    });
  });
});

describe("getSaleTool", () => {
  const saleId = REP_7_TWO_PRODUCTS_A_SERVICE_AND_A_RETURNED_PRODUCT;
  const date = "2026-11-03";
  const sold = SALES_WITH_UNCONVERTED_STAMPS_NO_Z[0];

  it("D-15: sends SaleId with the full site-local day and returns that exact sale", async () => {
    const client = salesClient();
    const result = await getSaleTool(saleId, date, client, client.cache);

    expect(client.calls.find((c) => c.url === "/sale/sales")?.params).toMatchObject({
      SaleId: saleId,
      StartSaleDateTime: "2026-11-03T00:00:00",
      EndSaleDateTime: "2026-11-03T23:59:59",
    });
    expect(result.sale).toEqual({
      id: saleId,
      saleDateTime: "2026-11-03T10:15:00",
      salesRepId: 7,
      clientId: "c1",
      locationId: 1,
      purchasedItems: sold.PurchasedItems,
      payments: sold.Payments,
    });
    expect(client.urls(), "explicit date needs no site lookup").not.toContain("/site/sites");
  });

  it("returns purchased items and payments as the API gives them, tip lines and returned lines included", async () => {
    const tip = product(10, 5, { Description: "Tip", CategoryId: 21 });
    const row = {
      Id: 77, SaleDateTime: "2026-11-04T12:00:00", SalesRepId: 8, ClientId: "c2", LocationId: 1,
      PurchasedItems: [product(100, 20), tip, product(101, 15, { Returned: true })],
      Payments: [{ Id: 1, Amount: 25, Method: 1, Type: "Cash" }],
    };
    const client = new RoutedClient({ "/sale/sales": page("Sales", [row]) });
    const result = await getSaleTool(77, "2026-11-04", client, client.cache);

    expect(result.sale.purchasedItems).toEqual(row.PurchasedItems);
    expect(result.sale.payments).toEqual(row.Payments);
  });

  it("throws a not-found error naming the id and day instead of returning an empty result", async () => {
    const client = salesClient();

    await expect(getSaleTool(999999, date, client, client.cache)).rejects.toThrow(
      "No sale 999999 on 2026-11-03 (site-local sale date)"
    );
  });

  it("treats the production empty 200 shape for a wrong id or day as not found", async () => {
    const client = new RoutedClient({ "/sale/sales": page("Sales", []) });

    await expect(getSaleTool(saleId, date, client, client.cache)).rejects.toThrow("No sale");
  });

  it("refuses to report a time when the site timezone cannot be resolved", async () => {
    const row = { Id: 1, SaleDateTime: "2026-11-10T07:25:00Z", SalesRepId: 7, ClientId: "c1", LocationId: 1 };
    const client = new RoutedClient({ "/sale/sales": page("Sales", [row]) });

    await expect(getSaleTool(1, "2026-11-10", client, client.cache)).rejects.toThrow("timezone");
  });

  it("converts the UTC time of day to the site zone and keeps the sale date, as getSales does (D-11)", async () => {
    const row = { Id: 1, SaleDateTime: "2026-11-10T07:25:00Z", SalesRepId: 7, ClientId: "c1", LocationId: 1 };
    const client = new RoutedClient({
      "/sale/sales": page("Sales", [row]),
      "/site/sites": page("Sites", [{ Id: -99, Name: "Stub", TimeZone: "Asia/Hong_Kong" }]),
    });

    expect((await getSaleTool(1, "2026-11-10", client, client.cache)).sale.saleDateTime).toBe("2026-11-10T15:25:00");
  });

  it("refuses a row whose recorded sale date differs from the requested day", async () => {
    const row = { Id: 1, SaleDateTime: "2026-11-04T10:00:00", SalesRepId: 7, ClientId: "c1", LocationId: 1 };
    const client = new RoutedClient({ "/sale/sales": page("Sales", [row]) });

    await expect(getSaleTool(1, "2026-11-03", client, client.cache)).rejects.toThrow(
      "dated 2026-11-04 for the requested day 2026-11-03"
    );
  });

  it("rejects a date that is not a real site-local YYYY-MM-DD day before reading", async () => {
    const client = salesClient();
    for (const bad of ["2026-11-31", "2026-1-03", "11/03/2026", "2026-11-03T00:00:00"]) {
      await expect(getSaleTool(1, bad, client, client.cache)).rejects.toThrow("YYYY-MM-DD");
    }
    expect(client.calls).toHaveLength(0);
  });

  it("rejects a sale id that is not a positive integer before reading", async () => {
    const client = salesClient();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(getSaleTool(bad, date, client, client.cache)).rejects.toThrow("positive integer");
    }
    expect(client.calls).toHaveLength(0);
  });

  it("refuses a response that carries the same SaleId more than once", async () => {
    const client = new RoutedClient({ "/sale/sales": page("Sales", [sold, sold]) });

    await expect(getSaleTool(saleId, date, client, client.cache)).rejects.toThrow("refusing ambiguous data");
  });
});

class PairCountedTwoSalesPerPageClient implements IMindbodyClient {
  readonly cache = new SimpleCache(5);
  salesCalls = 0;

  constructor(
    private readonly sales: Array<Record<string, unknown>>,
    private readonly totalFor: (rows: unknown[]) => number
  ) {}

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    if (url === "/staff/staff") return STAFF as T;
    if (url !== "/sale/sales") throw new Error(`unexpected GET ${url}`);
    this.salesCalls += 1;
    const offset = Number(config?.params?.Offset ?? 0);
    const rows = this.sales.slice(offset, offset + 2);
    return {
      PaginationResponse: { RequestedLimit: Number(config?.params?.Limit), RequestedOffset: offset, PageSize: rows.length, TotalResults: this.totalFor(rows) },
      Sales: rows,
    } as T;
  }

  async post<T>(): Promise<T> {
    throw new Error("getSales must not write");
  }

  async request<T>(): Promise<T> {
    throw new Error("not used");
  }
}

const pairSale = (id: number, payments: number) => ({
  Id: id, SaleDateTime: "2026-11-02T09:00:00", SalesRepId: 7, ClientId: `c${id}`, LocationId: 1,
  PurchasedItems: [product(100 + id, 10)],
  Payments: Array.from({ length: payments }, (_, p) => ({ Id: id * 10 + p, Amount: 10 / payments, Method: p + 1, Type: "Cash" })),
});

const pairs = (sales: Array<{ Payments: unknown[] }>) => sales.reduce((n, s) => n + s.Payments.length, 0);

describe("getSalesTool with a pair-counted TotalResults (issue #36)", () => {
  const runPaired = (client: PairCountedTwoSalesPerPageClient) =>
    getSalesTool({ startDate: "2026-11-01", endDate: "2026-11-11" }, client, client.cache);

  it("returns all 3 split-payment sales when every page, the empty last one included, reports TotalResults 6", async () => {
    const sales = [pairSale(1, 2), pairSale(2, 2), pairSale(3, 2)];
    const client = new PairCountedTwoSalesPerPageClient(sales, () => pairs(sales));
    const result = await runPaired(client);

    expect(result.sales.map((s) => s.id)).toEqual([1, 2, 3]);
    expect(result.totalSales).toBe(3);
    expect(result.sales.every((s) => s.payments.length === 2)).toBe(true);
    expect(client.salesCalls, "a full page of 2 then a short page of 1: the short page ends the walk").toBe(2);
  });

  it("D-12: returns all sales when the empty last page reports TotalResults 0, as the sandbox does", async () => {
    const sales = [pairSale(1, 2), pairSale(2, 2), pairSale(3, 2), pairSale(4, 1)];
    const client = new PairCountedTwoSalesPerPageClient(sales, (rows) => (rows.length ? pairs(sales) : 0));
    const result = await runPaired(client);

    expect(result.sales.map((s) => s.id)).toEqual([1, 2, 3, 4]);
  });

  it("does not stop early when sales without payments make the pair count smaller than the sale count (2 pairs, reached after the first page)", async () => {
    const sales = [pairSale(1, 1), pairSale(2, 1), pairSale(3, 0), pairSale(4, 0), pairSale(5, 0)];
    const client = new PairCountedTwoSalesPerPageClient(sales, () => pairs(sales));
    const result = await runPaired(client);

    expect(result.sales.map((s) => s.id)).toEqual([1, 2, 3, 4, 5]);
  });
});
