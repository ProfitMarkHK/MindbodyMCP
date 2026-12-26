import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { AxiosRequestConfig } from "axios";
import type { IMindbodyClient } from "../src/api/client.js";
import { SimpleCache } from "../src/cache/index.js";
import { SpecValidatingClient, SpecValidationError } from "./spec-validating-client.js";
import {
  getLocationsTool,
  getResourcesTool,
  getSessionTypesTool,
  getSitesTool,
  getStaffTool,
} from "../src/tools/siteManagement.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));

function makeClient(fixture: unknown) {
  return new SpecValidatingClient(spec, fixture);
}

function emptyCache() {
  return new SimpleCache(5);
}

const SITE = {
  Id: -99,
  Name: "Sandbox Studio",
  Description: "Spec-shaped site record",
  LogoUrl: "https://example.invalid/logo.png",
  PageColor1: "#000000",
  PageColor2: "#111111",
  PageColor3: "#222222",
  PageColor4: "#333333",
  AcceptsVisa: true,
  AcceptsMasterCard: true,
  AcceptsDiscover: false,
  AcceptsAmericanExpress: true,
  AllowsDashboardAccess: true,
  ContactEmail: "studio@example.invalid",
  TaxInclusivePrices: false,
  CurrencyIsoCode: "USD",
  CountryCode: "US",
  TimeZone: "America/Los_Angeles",
  SmsPackageEnabled: false,
  PricingLevel: "Consumer",
  AcceptsDirectDebit: true,
  LeadChannels: [{ Id: 1, Name: "Web", SalespipelineId: 4, StudioId: -99 }],
  PerStaffPricing: false,
};

const LOCATION = {
  Id: 1,
  Name: "Main Studio",
  Description: "Ground floor",
  HasClasses: true,
  PhoneExtension: "101",
  Address: "1 Loopback Lane",
  Address2: "Suite 2",
  City: "Localhost",
  StateProvCode: "CA",
  PostalCode: "90000",
  Latitude: 34.1,
  Longitude: -118.2,
  Phone: "555-0100",
  AdditionalImageURLs: ["https://example.invalid/studio.png", "https://example.invalid/locker.png"],
  Amenities: [
    { Id: 1, Name: "Lockers" },
    { Id: 2, Name: "Showers" },
  ],
  AverageRating: 4.5,
  BusinessDescription: "Yoga and pilates",
  SiteID: -99,
  Tax1: 0.0925,
  TotalNumberOfDeals: 12,
  TotalNumberOfRatings: 3,
};

const SECOND_LOCATION = { ...LOCATION, Id: 2, Name: "Annex", AdditionalImageURLs: [], Amenities: [] };

const SESSION_TYPE = {
  Id: 9,
  Name: "Personal Training",
  AvailableForAddOn: false,
  Category: "Appointment",
  CategoryId: 11,
  DefaultTimeLength: 60,
  NumDeducted: 1,
  OnlineDescription: "One to one coaching",
  ProgramId: 3,
  ResourceRequired: true,
  StaffTimeLength: 75,
  Subcategory: "One to One",
  SubcategoryId: 12,
  Type: "Appointment",
};

const STAFF = {
  Id: 4,
  FirstName: "Ada",
  LastName: "Lovelace",
  DisplayName: "Ada L",
  Name: "Ada Lovelace",
  Email: "ada@example.invalid",
  MobilePhone: "555-0123",
  HomePhone: "555-0124",
  WorkPhone: "555-0125",
  Address: "2 Analytical Way",
  City: "London",
  State: "ENG",
  PostalCode: "NW1 1AA",
  Country: "GB",
  ImageUrl: "https://example.invalid/ada.png",
  Bio: "<p>Analytical engine enthusiast</p>",
  IsMale: false,
  AppointmentInstructor: true,
  AlwaysAllowDoubleBooking: false,
  IndependentContractor: true,
  EmploymentStart: "2019-04-01T00:00:00",
  EmploymentEnd: null,
  Active: true,
  SortOrder: 2,
  ProviderIDs: ["p-1"],
};

const PROGRAM = {
  Id: 3,
  Name: "Yoga",
  ScheduleType: "Class",
  CancelOffset: 12,
  ContentFormats: ["InPerson"],
  PricingRelationships: [],
};

const RESOURCE = { Id: 77, Name: "Studio A" };

function fixtureWithEveryListKey(overrides: Record<string, unknown[]> = {}) {
  const lists: Record<string, unknown[]> = {
    Sites: [SITE],
    Locations: [LOCATION],
    SessionTypes: [SESSION_TYPE],
    StaffMembers: [STAFF],
    Programs: [PROGRAM],
    Resources: [RESOURCE],
    ...overrides,
  };
  const totalResults = Math.max(...Object.values(lists).map((rows) => rows.length), 0);
  return {
    ...lists,
    PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: totalResults, TotalResults: totalResults },
  };
}

const LIST_KEY_BY_URL: Record<string, string> = {
  "/site/sites": "Sites",
  "/site/locations": "Locations",
  "/site/sessiontypes": "SessionTypes",
  "/staff/staff": "StaffMembers",
  "/site/programs": "Programs",
  "/site/resources": "Resources",
};

class WireRecordingClient implements IMindbodyClient {
  readonly calls: Array<{ url: string; params: Record<string, unknown> | undefined }> = [];

  constructor(
    private readonly inner: SpecValidatingClient,
    private readonly failUrl?: string,
    private readonly silentServerPageCap = Number.POSITIVE_INFINITY,
    private readonly fixtureValue: Record<string, unknown> = {}
  ) {}

  async request<T>(config: AxiosRequestConfig, retries?: number): Promise<T> {
    this.record(config.url ?? "", config.params as Record<string, unknown> | undefined);
    return this.inner.request<T>(config, retries);
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    this.record(url, config?.params as Record<string, unknown> | undefined);
    if (url === this.failUrl) throw new Error(`stubbed failure: GET ${url}`);
    let page = await this.inner.get<any>(url, config);
    const thisEndpointsOwnRows = this.fixtureValue[LIST_KEY_BY_URL[url] ?? ""];
    if (Array.isArray(thisEndpointsOwnRows) && page?.PaginationResponse) {
      page = { ...page, PaginationResponse: { ...page.PaginationResponse, TotalResults: thisEndpointsOwnRows.length } };
    }
    if (page === null || typeof page !== "object" || !Number.isFinite(this.silentServerPageCap)) return page as T;
    const capped: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(page)) {
      capped[key] = Array.isArray(value) ? value.slice(0, this.silentServerPageCap) : value;
    }
    return capped as T;
  }

  async post<T>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    this.record(url, config?.params as Record<string, unknown> | undefined);
    return this.inner.post<T>(url, data, config);
  }

  private record(url: string, params: Record<string, unknown> | undefined): void {
    const onTheWire: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined) onTheWire[key] = value;
    }
    this.calls.push({ url, params: onTheWire });
  }

  paramsFor(url: string, index = 0): Record<string, unknown> | undefined {
    return this.calls.filter((call) => call.url === url)[index]?.params;
  }

  countFor(url: string): number {
    return this.calls.filter((call) => call.url === url).length;
  }
}

function recording(fixtureValue: unknown = fixtureWithEveryListKey(), failUrl?: string, silentServerPageCap?: number): WireRecordingClient {
  return new WireRecordingClient(makeClient(fixtureValue), failUrl, silentServerPageCap, fixtureValue as Record<string, unknown>);
}

describe("getSitesTool (C-26) — reads only fields the Site model has", () => {
  it("maps every documented Site property and derives totalLocations from the locations list", async () => {
    const client = recording(fixtureWithEveryListKey({ Locations: [LOCATION, SECOND_LOCATION] }));

    const result = await getSitesTool("-99", client, emptyCache());

    expect(result.error).toBeUndefined();
    expect(result.site).toEqual({
      id: -99,
      name: "Sandbox Studio",
      description: "Spec-shaped site record",
      logoUrl: "https://example.invalid/logo.png",
      pageColor1: "#000000",
      pageColor2: "#111111",
      pageColor3: "#222222",
      pageColor4: "#333333",
      acceptsVisa: true,
      acceptsMasterCard: true,
      acceptsDiscover: false,
      acceptsAmex: true,
      contactEmail: "studio@example.invalid",
      taxInclusivePrices: false,
      currency: "USD",
      countryCode: "US",
      timeZone: "America/Los_Angeles",
      totalLocations: 2,
    });
  });

  it("reads the site record and the locations through the same injected client and cache", async () => {
    const client = recording();
    const cache = emptyCache();

    await getSitesTool("-99", client, cache);

    expect(client.countFor("/site/sites")).toBeGreaterThan(0);
    expect(client.countFor("/site/locations")).toBe(1);
    const locations = await getLocationsTool(client, cache);
    expect(client.countFor("/site/locations"), "the site record's count and getLocationsTool share one cache entry, so the second read costs no request").toBe(1);
    expect(locations.totalLocations).toBe(1);
  });

  it("leaves totalLocations undefined (never 0) when the locations read fails", async () => {
    const client = recording(fixtureWithEveryListKey(), "/site/locations");

    const result = await getSitesTool("-99", client, emptyCache());

    expect(client.countFor("/site/locations")).toBe(1);
    expect(result.site?.currency, "fails open: the rest of the site record still comes back").toBe("USD");
    expect(result.site?.timeZone).toBe("America/Los_Angeles");
    expect(result.site?.totalLocations).toBeUndefined();
    expect(result.site?.totalLocations).not.toBe(0);
  });

  it("B144: leaves out totalLocations for a site other than the configured one, whose locations it cannot read", async () => {
    const saved = process.env.MINDBODY_SITE_ID;
    try {
      for (const [configured, expected] of [["100", undefined], ["-99", 1]] as const) {
        process.env.MINDBODY_SITE_ID = configured;
        const client = recording();
        const result = await getSitesTool("-99", client, emptyCache());
        expect(result.site?.id).toBe(-99);
        expect(result.site?.totalLocations).toBe(expected);
        expect(client.countFor("/site/locations")).toBe(expected === undefined ? 0 : 1);
      }
    } finally {
      if (saved === undefined) delete process.env.MINDBODY_SITE_ID;
      else process.env.MINDBODY_SITE_ID = saved;
    }
  });

  it("still refuses an ambiguous multi-site key instead of guessing", async () => {
    const client = new WireRecordingClient(makeClient({
      Sites: [SITE, { ...SITE, Id: 12345, Name: "Second Studio" }],
      PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: 2, TotalResults: 2 },
    }));

    const saved = process.env.MINDBODY_SITE_ID;
    delete process.env.MINDBODY_SITE_ID;
    try {
      const result = await getSitesTool(undefined, client, emptyCache());
      expect(result.site).toBeUndefined();
      expect(result.availableSites?.map((s) => s.id)).toEqual([-99, 12345]);
      expect(client.countFor("/site/locations"), "no site chosen, so no locations read was attempted either").toBe(0);
    } finally {
      if (saved === undefined) delete process.env.MINDBODY_SITE_ID;
      else process.env.MINDBODY_SITE_ID = saved;
    }
  });
});

describe("getLocationsTool (C-27) — image URLs are strings, and a location has no hours", () => {
  it("maps AdditionalImageURLs onto imageUrls and drops facilities and businessHours", async () => {
    const client = recording();

    const result = await getLocationsTool(client, emptyCache());

    expect(result.locations).toHaveLength(1);
    expect(result.locations[0]).toEqual({
      id: 1,
      name: "Main Studio",
      description: "Ground floor",
      hasClasses: true,
      phoneExtension: "101",
      address: "1 Loopback Lane",
      address2: "Suite 2",
      city: "Localhost",
      state: "CA",
      postalCode: "90000",
      latitude: 34.1,
      longitude: -118.2,
      phone: "555-0100",
      imageUrls: ["https://example.invalid/studio.png", "https://example.invalid/locker.png"],
      amenities: [
        { id: 1, name: "Lockers" },
        { id: 2, name: "Showers" },
      ],
    });
    expect(result.totalLocations).toBe(1);
  });

  it("reports an empty image list as an empty list, not as {id: undefined, name: undefined}", async () => {
    const client = recording(fixtureWithEveryListKey({ Locations: [SECOND_LOCATION] }));

    const [location] = (await getLocationsTool(client, emptyCache())).locations;

    expect(location.imageUrls).toEqual([]);
    expect(location.amenities).toEqual([]);
  });

  it("pages the locations list rather than reading page one (the server caps each page at one row but reports the full TotalResults)", async () => {
    const client = recording(fixtureWithEveryListKey({ Locations: [LOCATION, SECOND_LOCATION] }), undefined, 1);

    const result = await getLocationsTool(client, emptyCache());

    expect(result.locations.map((l) => l.id)).toEqual([1, 2]);
    expect(result.totalLocations).toBe(2);
    expect(client.paramsFor("/site/locations")).toMatchObject({ Limit: 200, Offset: 0 });
    expect(client.paramsFor("/site/locations", 1)).toMatchObject({ Limit: 200, Offset: 1 });
    expect(client.countFor("/site/locations")).toBeGreaterThan(1);
  });

  it("still honours a cached raw { Locations, PaginationResponse } response", async () => {
    const cache = emptyCache();
    cache.setSiteWide(
      "locations",
      { Locations: [SECOND_LOCATION], PaginationResponse: { TotalResults: 2 } },
      60
    );
    const client = recording();

    const result = await getLocationsTool(client, cache);

    expect(client.countFor("/site/locations")).toBe(0);
    expect(result.locations.map((l) => l.id)).toEqual([2]);
    expect(result.totalLocations).toBe(2);
  });
});

describe("getResourcesTool (C-28, D-2) — sends only the parameters the path defines", () => {
  it("maps the observed {Id, Name} rows and sends the documented filters", async () => {
    const client = recording();

    const result = await getResourcesTool([1], [3], [77], ["Class"], true, client);

    expect(result.resources).toEqual([{ id: 77, name: "Studio A" }]);
    expect(result.totalResources).toBe(1);
    expect(client.paramsFor("/site/resources")).toEqual({
      LocationIds: [1],
      ProgramIds: [3],
      ResourceIds: [77],
      ScheduleTypes: ["Class"],
      IncludeInactive: true,
      Limit: 200,
      Offset: 0,
    });
  });

  it("never sends the undocumented SessionTypeIds, LocationId, StartDateTime or EndDateTime", async () => {
    const client = recording();

    await getResourcesTool([1], undefined, undefined, undefined, undefined, client);

    const params = client.paramsFor("/site/resources") as Record<string, unknown>;
    expect("SessionTypeIds" in params, "SessionTypeIds answers HTTP 500 in the sandbox (D-2)").toBe(false);
    expect("LocationId" in params).toBe(false);
    expect("StartDateTime" in params).toBe(false);
    expect("EndDateTime" in params).toBe(false);
    expect(params.LocationIds).toEqual([1]);
    expect("ProgramIds" in params, "an unset filter is left off entirely").toBe(false);
    expect("ResourceIds" in params).toBe(false);
    expect("ScheduleTypes" in params).toBe(false);
    expect("IncludeInactive" in params).toBe(false);
  });

  it("D-2: rejects the undocumented SessionTypeIds through spec validation", async () => {
    const client = makeClient(fixtureWithEveryListKey());

    await expect(
      client.get("/site/resources", { params: { SessionTypeIds: [999], Limit: 200, Offset: 0 } })
    ).rejects.toThrow(SpecValidationError);
  });

});

describe("getSessionTypesTool (C-29) — drops defaultDurationType, keeps the real fields", () => {
  it("maps the fourteen documented SessionType properties", async () => {
    const client = recording();

    const result = await getSessionTypesTool([3], false, client);

    expect(result.totalSessionTypes).toBe(1);
    expect(result.sessionTypes[0]).toEqual({
      id: 9,
      name: "Personal Training",
      defaultDuration: 60,
      staffTimeLength: 75,
      resourceRequired: true,
      numDeducted: 1,
      programId: 3,
      category: "Appointment",
      categoryId: 11,
      subcategory: "One to One",
      subcategoryId: 12,
      type: "Appointment",
    });
    expect(client.paramsFor("/site/sessiontypes")).toEqual({
      ProgramIds: [3],
      OnlineOnly: false,
      Limit: 200,
      Offset: 0,
    });
  });

  it("passes programIds through as the documented request.programIDs parameter", async () => {
    const client = recording();

    await getSessionTypesTool([3, 4], true, client);

    expect(client.paramsFor("/site/sessiontypes"), "case-insensitive on the wire: ProgramIds satisfies request.programIDs").toMatchObject({
      ProgramIds: [3, 4],
      OnlineOnly: true,
    });
  });
});

describe("getStaffTool (C-30) — singular filters, and IsMale capitalised", () => {
  it("maps every documented Staff property the tool reads", async () => {
    const client = recording();

    const result = await getStaffTool(undefined, undefined, undefined, undefined, undefined, client);

    expect(result.totalStaff).toBe(1);
    expect(result.staff[0]).toEqual({
      id: 4,
      firstName: "Ada",
      lastName: "Lovelace",
      name: "Ada Lovelace",
      email: "ada@example.invalid",
      mobilePhone: "555-0123",
      homePhone: "555-0124",
      workPhone: "555-0125",
      address: "2 Analytical Way",
      city: "London",
      state: "ENG",
      postalCode: "NW1 1AA",
      country: "GB",
      imageUrl: "https://example.invalid/ada.png",
      bio: "<p>Analytical engine enthusiast</p>",
      isMale: false,
      appointmentInstructor: true,
      alwaysAllowDoubleBooking: false,
      independentContractor: true,
      employmentStart: "2019-04-01T00:00:00",
      employmentEnd: null,
    });
  });

  it("sends singular SessionTypeId and LocationId, never the silently-ignored plurals", async () => {
    const client = recording();

    await getStaffTool([4], ["Active"], 9, 1, "2026-10-01T09:00:00", client);

    expect(client.paramsFor("/staff/staff")).toEqual({
      StaffIds: [4],
      Filters: ["Active"],
      SessionTypeId: 9,
      LocationId: 1,
      StartDateTime: "2026-10-01T09:00:00",
      Limit: 200,
      Offset: 0,
    });
  });

  it("sends no IncludeInactive: /staff/staff documents it, but this tool does not expose it", async () => {
    const client = recording();

    await getStaffTool(undefined, undefined, undefined, undefined, undefined, client);

    expect("IncludeInactive" in (client.paramsFor("/staff/staff") as Record<string, unknown>)).toBe(false);
  });

  it("omits every filter the caller did not ask for", async () => {
    const client = recording();

    await getStaffTool(undefined, undefined, undefined, undefined, undefined, client);

    const params = client.paramsFor("/staff/staff") as Record<string, unknown>;
    expect("SessionTypeId" in params).toBe(false);
    expect("LocationId" in params).toBe(false);
    expect("StartDateTime" in params).toBe(false);
    expect(params.Limit).toBe(200);
  });

  it("rejects the plural SessionTypeIds and LocationIds through spec validation", async () => {
    const client = makeClient(fixtureWithEveryListKey());

    await expect(
      client.get("/staff/staff", { params: { SessionTypeIds: [999], Limit: 200, Offset: 0 } })
    ).rejects.toThrow(SpecValidationError);
    await expect(
      client.get("/staff/staff", { params: { LocationIds: [999], Limit: 200, Offset: 0 } })
    ).rejects.toThrow(SpecValidationError);
  });
});

describe("src/tools/siteManagement.ts — no reads of fields that do not exist", () => {
  const sourceWithoutComments = readFileSync(resolve(__dirname, "../src/tools/siteManagement.ts"), "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

  for (const phantom of [
    "ESI",
    "TotalLocations",
    "DefaultTimeLengthType",
    "BusinessHours",
    "businessHours",
    "facilities",
    "SessionTypeIds",
  ]) {
    it(`never reads ${phantom}`, () => {
      expect(sourceWithoutComments).not.toContain(phantom);
    });
  }

  it("reads IsMale, not the lower-cased isMale the API never sends", () => {
    expect(sourceWithoutComments).toContain("member.IsMale");
    expect(sourceWithoutComments).not.toContain("member.isMale");
  });
});