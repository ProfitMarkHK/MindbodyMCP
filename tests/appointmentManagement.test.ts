import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { AxiosRequestConfig } from "axios";
import type { IMindbodyClient } from "../src/api/client.js";
import { SpecValidatingClient, SpecValidationError } from "./spec-validating-client.js";
import {
  addAppointmentTool,
  cancelAppointmentsTool,
  getActiveSessionTimesTool,
  getScheduleItemsTool,
  getStaffAppointmentsTool,
  getStaffAppointmentCountsTool,
  updateAppointmentTool,
} from "../src/tools/appointmentManagement.js";
import { checkoutShoppingCartTool } from "../src/tools/salesManagement.js";
import { SimpleCache } from "../src/cache/index.js";
import { LATE_CANCEL_RULES_ENV, LATE_CANCEL_WINDOW_ENV } from "../src/utils/lateCancel.js";
import {
  SITE_TIMEZONE_ENV,
  epochMsToSiteLocal,
  resetSiteTimeWarningForTests,
  siteDateString,
  siteDateStringPlusDays,
} from "../src/utils/siteTime.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const CLIENT = "C-100";
const SANDBOX_SITE_ZONE = "America/Los_Angeles";
const FROZEN_NOW = new Date("2026-06-15T19:00:00Z");

beforeEach(() => {
  setSystemTime(FROZEN_NOW);
});
afterEach(() => {
  setSystemTime();
});

function siteLocal(offsetMs: number, timeZone: string = SANDBOX_SITE_ZONE): string {
  return epochMsToSiteLocal(Date.now() + offsetMs, timeZone);
}

const ROW_STARTS_IN_HOURS = 48;
const WINDOW_HOURS_COVERING_ROW_START = String(ROW_STARTS_IN_HOURS + 24);

function row(id: number, overrides: Record<string, unknown> = {}) {
  return { Id: id, ClientId: CLIENT, Status: "Booked", StartDateTime: siteLocal(ROW_STARTS_IN_HOURS * HOUR_MS), ...overrides };
}

class RecordingClient implements IMindbodyClient {
  readonly gets: Array<{ url: string; params: Record<string, unknown> }> = [];
  readonly posts: Array<{ url: string; data: any }> = [];
  readonly cache = new SimpleCache(5);
  siteZone: string | null = SANDBOX_SITE_ZONE;
  private readonly validator = new SpecValidatingClient(spec, {});

  constructor(
    private readonly rows: unknown[] = [],
    private readonly onPost: (url: string, data: any, index: number) => unknown = (_url, data) => ({
      Appointment: { Id: data.AppointmentId, Status: data.Execute === "latecancel" ? "LateCancelled" : "Cancelled", StartDateTime: "echoed" },
    })
  ) {}

  get callCount(): number {
    return this.gets.length + this.posts.length;
  }

  get siteGets() {
    return this.gets.filter((get) => get.url === "/site/sites");
  }

  get dataGets() {
    return this.gets.filter((get) => get.url !== "/site/sites");
  }

  async request<T>(): Promise<T> {
    throw new Error("request() is not used by these tools");
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    await this.validator.get(url, config);
    this.gets.push({ url, params: config?.params ?? {} });
    if (url === "/site/sites") {
      return {
        Sites: [{ Id: -99, Name: "Stub", ...(this.siteZone === null ? {} : { TimeZone: this.siteZone }) }],
        PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: 1, TotalResults: 1 },
      } as T;
    }
    return { Appointments: this.rows, PaginationResponse: { TotalResults: this.rows.length } } as T;
  }

  async post<T>(url: string, data?: any): Promise<T> {
    await this.validator.post(url, data);
    this.posts.push({ url, data });
    return this.onPost(url, data, this.posts.length - 1) as T;
  }
}

describe("cancelAppointmentsTool — request-shape guards make no calls at all", () => {
  it("rejects more than the limit as a whole, without truncating", async () => {
    const client = new RecordingClient([row(1), row(2), row(3), row(4)]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 2, 3, 4], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.cancelled).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].id).toBe(-1);
    expect(result.rejected[0].reason).toContain("at most 3");
    expect(client.callCount).toBe(0);
  });

  it("rejects duplicate ids", async () => {
    const client = new RecordingClient([row(1)]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected).toEqual([{ id: 1, reason: "duplicate appointment id in request" }]);
    expect(client.callCount).toBe(0);
  });

  it("rejects an empty id list, non-integer ids and an empty clientId", async () => {
    const client = new RecordingClient([row(1)]);
    expect((await cancelAppointmentsTool(CLIENT, [], false, false, undefined, client, client.cache)).rejected[0].id).toBe(-1);
    const bad = await cancelAppointmentsTool(CLIENT, [1, 2.5, -3], false, false, undefined, client, client.cache);
    expect(bad.rejected.map((entry) => entry.id)).toEqual([2.5, -3]);
    const noClient = await cancelAppointmentsTool("  ", [1], false, false, undefined, client, client.cache);
    expect(noClient.rejected).toEqual([{ id: -1, reason: "clientId must be a non-empty string" }]);
    expect(client.callCount).toBe(0);
  });
});

describe("cancelAppointmentsTool — verification guards make no writes", () => {
  it("resolves the site zone first, then looks up with spec-valid params: the ids, the single ClientId, site-today onward", async () => {
    const client = new RecordingClient([row(1)]);
    await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(client.gets.map((get) => get.url)).toEqual(["/site/sites", "/appointment/staffappointments"]);
    const { params } = client.gets[1];
    expect(params.AppointmentIds).toEqual([1]);
    expect(params.ClientId).toBe(CLIENT);
    expect(params.StartDate).toBe(siteDateString(new Date(), SANDBOX_SITE_ZONE));
    expect(params.EndDate).toBe(siteDateStringPlusDays(new Date(), SANDBOX_SITE_ZONE, 730));
    expect(params.StaffIds).toBeUndefined();
  });

  it("uses the cached site record on a second call", async () => {
    const client = new RecordingClient([row(1)]);
    await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(client.siteGets).toHaveLength(1);
  });

  it("treats another client's appointment as not found, without naming the owner", async () => {
    const client = new RecordingClient([row(1), row(2, { ClientId: "C-200" })]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 2], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected).toEqual([{ id: 2, reason: "not found for this client" }]);
    expect(JSON.stringify(result)).not.toContain("C-200");
    expect(client.posts).toHaveLength(0);
  });

  it("D-4: refuses an already-cancelled appointment as not found, because staffappointments omits cancelled rows", async () => {
    const client = new RecordingClient([row(1)]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 9], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected).toEqual([{ id: 9, reason: "not found for this client" }]);
    expect(client.posts).toHaveLength(0);
  });

  it("compares ClientId as strings, strictly", async () => {
    const client = new RecordingClient([row(1, { ClientId: 100 })]);
    const numeric = await cancelAppointmentsTool("100", [1], false, false, undefined, client, client.cache);
    expect(numeric.success).toBe(true);
    const prefixClient = new RecordingClient([row(1, { ClientId: 100 })]);
    const prefix = await cancelAppointmentsTool("10", [1], false, false, undefined, prefixClient, prefixClient.cache);
    expect(prefix.rejected).toEqual([{ id: 1, reason: "not found for this client" }]);
  });

  it("rejects an id the lookup did not return", async () => {
    const client = new RecordingClient([row(1)]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 7], false, false, undefined, client, client.cache);
    expect(result.rejected).toEqual([{ id: 7, reason: "not found for this client" }]);
    expect(client.posts).toHaveLength(0);
  });

  it("rejects an id the lookup returned twice", async () => {
    const client = new RecordingClient([row(1), row(1)]);
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.rejected[0].id).toBe(1);
    expect(result.rejected[0].reason).toContain("more than once");
    expect(client.posts).toHaveLength(0);
  });

  it("rejects an appointment that has already started", async () => {
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(-60 * 60 * 1000) })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.rejected).toEqual([{ id: 1, reason: "appointment has already started or is in the past" }]);
    expect(client.posts).toHaveLength(0);
  });

  it("rejects an unparseable start time", async () => {
    const client = new RecordingClient([row(1, { StartDateTime: "not a date" })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.rejected).toEqual([{ id: 1, reason: "appointment start time could not be parsed" }]);
    expect(client.posts).toHaveLength(0);
  });

  for (const status of ["Cancelled", "LateCancelled", "Completed", "NoShow"]) {
    it(`rejects an appointment whose status is ${status}`, async () => {
      const client = new RecordingClient([row(1, { Status: status })]);
      const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
      expect(result.rejected).toEqual([{ id: 1, reason: `appointment status is ${status}, which cannot be cancelled` }]);
      expect(client.posts).toHaveLength(0);
    });
  }

  it("cancels a future Requested appointment", async () => {
    const client = new RecordingClient([row(1, { Status: "Requested" })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts).toHaveLength(1);
  });

  for (const status of ["None", "Mystery"]) {
    it(`refuses a future appointment whose status is ${status}`, async () => {
      const client = new RecordingClient([row(1, { Status: status })]);
      const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].reason).toContain(status);
      expect(client.posts).toHaveLength(0);
    });
  }

  it("rejects an Arrived appointment that has not started yet, plain or late (even inside the window), and says how to proceed", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = WINDOW_HOURS_COVERING_ROW_START;
    try {
      for (const lateCancel of [false, true]) {
        const client = new RecordingClient([row(1, { Status: "Arrived" })]);
        const result = await cancelAppointmentsTool(CLIENT, [1], lateCancel, false, undefined, client, client.cache);
        expect(result.success).toBe(false);
        expect(result.rejected).toHaveLength(1);
        expect(result.rejected[0].reason).toContain("appointment status is Arrived, which cannot be cancelled");
        expect(result.rejected[0].reason).toContain("unarrive");
        expect(result.rejected[0].reason).toContain("Mindbody directly");
        expect(client.posts).toHaveLength(0);
      }
    } finally {
      delete process.env[LATE_CANCEL_WINDOW_ENV];
    }
  });

  it("is all-or-nothing: one good and one bad id cancels neither", async () => {
    const client = new RecordingClient([row(1), row(2, { Status: "Cancelled" })]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 2], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.cancelled).toEqual([]);
    expect(result.rejected.map((entry) => entry.id)).toEqual([2]);
    expect(client.posts).toHaveLength(0);
  });

  it("reports a failed lookup and makes no writes", async () => {
    const client = new RecordingClient([row(1)]);
    const realGet = client.get.bind(client);
    client.get = async <T,>(url: string, config?: AxiosRequestConfig): Promise<T> => {
      if (url === "/site/sites") return realGet<T>(url, config);
      throw new Error("Mindbody API Error: down (Code: 500)");
    };
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0]).toEqual({ id: -1, reason: "appointment lookup failed: Mindbody API Error: down (Code: 500)" });
    expect(client.posts).toHaveLength(0);
  });
});

async function withProcessTz<T>(tz: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.TZ;
  process.env.TZ = tz;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

const HOST_MINUTES_BEHIND_UTC_ON_15_JANUARY: Record<string, number> = {
  "Asia/Hong_Kong": -480,
  "America/Los_Angeles": 480,
};

describe("cancelAppointmentsTool — the start-time guard uses the SITE's zone, not the process's (a process-local parse put an LA site's +2h in the past from HK, and an HK site's -2h in the future from LA)", () => {
  for (const processTz of ["Asia/Hong_Kong", "America/Los_Angeles"]) {
    for (const siteTz of ["America/Los_Angeles", "Asia/Hong_Kong"]) {
      it(`process TZ=${processTz}, site ${siteTz}: +2h is accepted, -2h is rejected`, async () => {
        await withProcessTz(processTz, async () => {
          expect(new Date(2026, 0, 15).getTimezoneOffset(), "the process zone really switched").toBe(HOST_MINUTES_BEHIND_UTC_ON_15_JANUARY[processTz]);

          const future = new RecordingClient([row(1, { StartDateTime: siteLocal(2 * HOUR_MS, siteTz) })]);
          future.siteZone = siteTz;
          const accepted = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, future, future.cache);
          expect(accepted.rejected).toEqual([]);
          expect(accepted.success).toBe(true);
          expect(future.posts).toHaveLength(1);

          const past = new RecordingClient([row(2, { StartDateTime: siteLocal(-2 * HOUR_MS, siteTz) })]);
          past.siteZone = siteTz;
          const rejected = await cancelAppointmentsTool(CLIENT, [2], false, false, undefined, past, past.cache);
          expect(rejected.success).toBe(false);
          expect(rejected.rejected).toEqual([{ id: 2, reason: "appointment has already started or is in the past" }]);
          expect(past.posts).toHaveLength(0);

          expect(past.dataGets[0].params.StartDate, "the lookup window starts on the site's calendar date").toBe(siteDateString(new Date(), siteTz));
        });
      });
    }
  }
});

describe("cancelAppointmentsTool — lateCancel is bounded to the site's late-cancel window", () => {
  beforeEach(() => {
    delete process.env[LATE_CANCEL_WINDOW_ENV];
  });
  afterEach(() => {
    delete process.env[LATE_CANCEL_WINDOW_ENV];
  });

  it("late-cancels an appointment inside the window", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(6 * HOUR_MS) })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts.map((post) => post.data.Execute)).toEqual(["latecancel"]);
  });

  it("refuses a late cancel outside the window, whole request, with no write", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(6 * HOUR_MS) }), row(2, { StartDateTime: siteLocal(30 * DAY_MS) })]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 2], true, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].id).toBe(2);
    expect(result.rejected[0].reason).toContain("outside the site's late-cancel window");
    expect(client.posts).toEqual([]);
  });

  it("still allows a plain cancel outside the window", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(30 * DAY_MS) })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts.map((post) => post.data.Execute)).toEqual(["cancel"]);
  });

  for (const value of [undefined, "", "abc", "0", "-5", "Infinity"]) {
    it(`refuses lateCancel with no call at all when the window is ${JSON.stringify(value)}`, async () => {
      if (value !== undefined) process.env[LATE_CANCEL_WINDOW_ENV] = value;
      const client = new RecordingClient([row(1)]);
      const result = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].id).toBe(-1);
      expect(result.rejected[0].reason).toContain(LATE_CANCEL_WINDOW_ENV);
      expect(client.callCount).toBe(0);
    });
  }
});

describe("cancelAppointmentsTool — per-program late-cancel rules (issue #21)", () => {
  beforeEach(() => {
    delete process.env[LATE_CANCEL_WINDOW_ENV];
    delete process.env[LATE_CANCEL_RULES_ENV];
  });
  afterEach(() => {
    delete process.env[LATE_CANCEL_WINDOW_ENV];
    delete process.env[LATE_CANCEL_RULES_ENV];
  });

  it("applies a matching programId rule instead of the default", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    process.env[LATE_CANCEL_RULES_ENV] = JSON.stringify([{ programId: 3, hours: 2 }]);
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(10 * HOUR_MS), ProgramId: 3, SessionTypeId: 7 })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain(`more than 2 hour(s)`);
    expect(result.rejected[0].reason).toContain(`${LATE_CANCEL_RULES_ENV}[0] (programId 3)`);
    expect(client.posts).toEqual([]);
  });

  it("falls back to the default window when the rule does not match", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    process.env[LATE_CANCEL_RULES_ENV] = JSON.stringify([{ programId: 3, hours: 2 }]);
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(10 * HOUR_MS), ProgramId: 4, SessionTypeId: 7 })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts.map((post) => post.data.Execute)).toEqual(["latecancel"]);
  });

  it("refuses when no rule matches and there is no default, with no write", async () => {
    process.env[LATE_CANCEL_RULES_ENV] = JSON.stringify([{ programId: 3, hours: 24 }]);
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(10 * HOUR_MS), ProgramId: 4 })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain(LATE_CANCEL_WINDOW_ENV);
    expect(client.posts).toEqual([]);
  });

  it("refuses when a serviceId rule comes first: an appointment carries no pricing-option id", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    process.env[LATE_CANCEL_RULES_ENV] = JSON.stringify([{ serviceId: 10, hours: 2 }]);
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(10 * HOUR_MS), ProgramId: 3, ClientServiceId: 10 })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toBe(`late cancel refused: cannot tell whether ${LATE_CANCEL_RULES_ENV}[0] (serviceId 10) applies, because the booking's serviceId is not known; pass lateCancel: false to cancel normally`);
    expect(client.posts).toEqual([]);
  });

  it("refuses lateCancel with no call at all on malformed rules, but lateCancel: false is unaffected", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    process.env[LATE_CANCEL_RULES_ENV] = '[{"programId":"three","hours":2}]';
    const late = new RecordingClient([row(1)]);
    const refused = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, late, late.cache);
    expect(refused.success).toBe(false);
    expect(refused.rejected[0].reason).toContain('rule 0 {"programId":"three","hours":2}');
    expect(late.callCount).toBe(0);

    const plain = new RecordingClient([row(1)]);
    const ok = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, plain, plain.cache);
    expect(ok.success).toBe(true);
    expect(plain.posts.map((post) => post.data.Execute)).toEqual(["cancel"]);
  });
});

describe("cancelAppointmentsTool — fails closed without a site timezone", () => {
  let savedEnv: string | undefined;
  beforeEach(() => {
    savedEnv = process.env[SITE_TIMEZONE_ENV];
    delete process.env[SITE_TIMEZONE_ENV];
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[SITE_TIMEZONE_ENV];
    else process.env[SITE_TIMEZONE_ENV] = savedEnv;
  });

  it("refuses, with no lookup and no write, when the site record has no TimeZone", async () => {
    const client = new RecordingClient([row(1)]);
    client.siteZone = null;
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.cancelled).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].id).toBe(-1);
    expect(result.rejected[0].reason).toStartWith("site timezone unavailable: Cannot determine the site timezone");
    expect(result.message).toContain("no appointments were cancelled");
    expect(client.siteGets).toHaveLength(1);
    expect(client.dataGets).toHaveLength(0);
    expect(client.posts).toHaveLength(0);
  });

  it("refuses, with no write, when the site lookup itself fails", async () => {
    const client = new RecordingClient([row(1)]);
    client.get = async () => {
      throw new Error("Mindbody API Error: down (Code: 500)");
    };
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].id).toBe(-1);
    expect(result.rejected[0].reason).toContain("site lookup failed: Mindbody API Error: down (Code: 500)");
    expect(client.posts).toHaveLength(0);
  });

  it("refuses when the site's zone is not a valid IANA name", async () => {
    const client = new RecordingClient([row(1)]);
    client.siteZone = "Pacific Standard Time";
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain('no usable TimeZone (got "Pacific Standard Time")');
    expect(client.posts).toHaveLength(0);
  });

  it("honours MINDBODY_SITE_TIMEZONE when the API has no zone", async () => {
    process.env[SITE_TIMEZONE_ENV] = "Asia/Hong_Kong";
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(2 * HOUR_MS, "Asia/Hong_Kong") })]);
    client.siteZone = null;
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts).toHaveLength(1);
  });

  it("refuses to write when MINDBODY_SITE_TIMEZONE disagrees with the site record's zone", async () => {
    process.env[SITE_TIMEZONE_ENV] = "Asia/Hong_Kong";
    const client = new RecordingClient([row(1)]);
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].id).toBe(-1);
    expect(result.rejected[0].reason).toContain("disagrees with the site record's TimeZone");
    expect(client.dataGets).toHaveLength(0);
    expect(client.posts).toHaveLength(0);
  });

  it("refuses to write on an ambiguous multi-site key even with MINDBODY_SITE_TIMEZONE set", async () => {
    process.env[SITE_TIMEZONE_ENV] = SANDBOX_SITE_ZONE;
    const savedSiteId = process.env.MINDBODY_SITE_ID;
    delete process.env.MINDBODY_SITE_ID;
    try {
      const client = new RecordingClient([row(1)]);
      client.get = async () =>
        ({
          Sites: [{ Id: 1, Name: "A", TimeZone: SANDBOX_SITE_ZONE }, { Id: 2, Name: "B", TimeZone: SANDBOX_SITE_ZONE }],
          PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: 2, TotalResults: 2 },
        }) as any;
      const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].reason).toContain("this API key reaches 2 sites");
      expect(client.posts).toHaveLength(0);
    } finally {
      if (savedSiteId !== undefined) process.env.MINDBODY_SITE_ID = savedSiteId;
    }
  });
});

describe("cancelAppointmentsTool — execution", () => {
  it("cancels each verified id with exactly one POST, Execute cancel, SendEmail false", async () => {
    const start1 = siteLocal(2 * DAY_MS);
    const start2 = siteLocal(2 * DAY_MS);
    const client = new RecordingClient([
      row(1, { StartDateTime: start1 }),
      row(2, { StartDateTime: start2 }),
      { Id: 99, ClientId: CLIENT },
    ]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 2], undefined, undefined, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(result.rejected).toEqual([]);
    expect(result.cancelled).toEqual([
      { id: 1, status: "Cancelled", startDateTime: start1 },
      { id: 2, status: "Cancelled", startDateTime: start2 },
    ]);
    expect(client.posts).toEqual([
      { url: "/appointment/updateappointment", data: { AppointmentId: 1, Execute: "cancel", SendEmail: false } },
      { url: "/appointment/updateappointment", data: { AppointmentId: 2, Execute: "cancel", SendEmail: false } },
    ]);
  });

  it("D-14: reports the requested cancel and the verified start when Mindbody echoes NoShow placeholders (issue #82)", async () => {
    const start = siteLocal(2 * DAY_MS);
    const client = new RecordingClient([row(1, { StartDateTime: start })], () => ({
      Appointment: { Id: 1, Status: "NoShow", StartDateTime: "0001-01-01T00:00:00" },
    }));
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(result.cancelled).toEqual([{ id: 1, status: "Cancelled", startDateTime: start }]);
    expect(client.posts).toHaveLength(1);
  });

  it("reports LateCancelled and the verified start despite placeholder echoes (issue #82)", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = WINDOW_HOURS_COVERING_ROW_START;
    try {
      const start = siteLocal(2 * DAY_MS);
      const client = new RecordingClient([row(1, { StartDateTime: start })], () => ({
        Appointment: { Id: 1, Status: "NoShow", StartDateTime: "0001-01-01T00:00:00" },
      }));
      const result = await cancelAppointmentsTool(CLIENT, [1], true, false, undefined, client, client.cache);
      expect(result.success).toBe(true);
      expect(result.cancelled).toEqual([{ id: 1, status: "LateCancelled", startDateTime: start }]);
    } finally {
      delete process.env[LATE_CANCEL_WINDOW_ENV];
    }
  });

  it("sends Test: true on a dry run and reports that nothing was cancelled", async () => {
    const client = new RecordingClient([row(1), row(2), { Id: 99, ClientId: CLIENT }]);
    const result = await cancelAppointmentsTool(CLIENT, [1, 2], undefined, undefined, true, client, client.cache);
    expect(result).toMatchObject({ success: true, dryRun: true, cancelled: [], rejected: [] });
    expect(result.message).toContain("saved nothing");
    expect(client.posts.map((post) => post.data)).toEqual([
      { AppointmentId: 1, Execute: "cancel", SendEmail: false, Test: true },
      { AppointmentId: 2, Execute: "cancel", SendEmail: false, Test: true },
    ]);
  });

  it("still applies the verification guards to a dry run", async () => {
    const client = new RecordingClient([row(1, { Status: "Cancelled" })]);
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, true, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain("cannot be cancelled");
    expect(client.posts).toHaveLength(0);
  });

  it("refuses a dry run combined with lateCancel, sendEmail or a non-boolean test", async () => {
    for (const args of [
      [true, false, true],
      [false, true, true],
      [false, false, "true"],
    ] as const) {
      const client = new RecordingClient([row(1)]);
      const result = await cancelAppointmentsTool(CLIENT, [1], args[0], args[1], args[2] as any, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].reason).toContain("test");
      expect(client.callCount).toBe(0);
    }
  });

  it("does not claim a cancellation when a dry run fails partway through", async () => {
    const client = new RecordingClient([row(1), row(2), row(3)], (_url, data, index) => {
      if (index === 1) throw new Error("Mindbody API Error: Test mode is not allowed (Code: 400)");
      return { Appointment: { Id: data.AppointmentId, Status: "Cancelled" } };
    });
    const result = await cancelAppointmentsTool(CLIENT, [1, 2, 3], false, false, true, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.cancelled).toEqual([]);
    expect(result.message).toContain("nothing was saved");
    expect(result.message).not.toContain("Cancelled 1");
  });

  it("sends Execute latecancel and honours sendEmail", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = WINDOW_HOURS_COVERING_ROW_START;
    try {
      const start = siteLocal(2 * DAY_MS);
      const client = new RecordingClient([row(1, { StartDateTime: start })]);
      const result = await cancelAppointmentsTool(CLIENT, [1], true, true, undefined, client, client.cache);
      expect(result.cancelled).toEqual([{ id: 1, status: "LateCancelled", startDateTime: start }]);
      expect(client.posts.map((post) => post.data)).toEqual([{ AppointmentId: 1, Execute: "latecancel", SendEmail: true }]);
    } finally {
      delete process.env[LATE_CANCEL_WINDOW_ENV];
    }
  });

  it("reports the verified start time even when the response is empty", async () => {
    const start = siteLocal(3 * DAY_MS);
    const client = new RecordingClient([row(1, { StartDateTime: start })], () => ({}));
    const result = await cancelAppointmentsTool(CLIENT, [1], false, false, undefined, client, client.cache);
    expect(result.cancelled).toEqual([{ id: 1, status: "Cancelled", startDateTime: start }]);
  });

  it("stops at the first failure and reports what was and was not done", async () => {
    const start1 = siteLocal(2 * DAY_MS);
    const client = new RecordingClient([row(1, { StartDateTime: start1 }), row(2), row(3)], (_url, _data, index) => {
      if (index === 1) throw new Error("Mindbody API Error: nope (Code: 400)");
      return { Appointment: { Status: "NoShow", StartDateTime: "0001-01-01T00:00:00" } };
    });
    const result = await cancelAppointmentsTool(CLIENT, [1, 2, 3], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.cancelled).toEqual([{ id: 1, status: "Cancelled", startDateTime: start1 }]);
    expect(result.rejected).toEqual([{ id: 2, reason: "Mindbody API Error: nope (Code: 400)" }]);
    expect(result.message).toContain("Not attempted: 3");
    expect(client.posts.map((post) => post.data.AppointmentId), "appointment 3 was never attempted").toEqual([1, 2]);
  });

  it("with two ids, a failure on the second leaves one cancelled and one rejected", async () => {
    const start1 = siteLocal(2 * DAY_MS);
    const client = new RecordingClient([row(1, { StartDateTime: start1 }), row(2)], (_url, _data, index) => {
      if (index === 1) throw new Error("boom");
      return { Appointment: { Status: "NoShow", StartDateTime: "0001-01-01T00:00:00" } };
    });
    const result = await cancelAppointmentsTool(CLIENT, [1, 2], false, false, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.cancelled).toEqual([{ id: 1, status: "Cancelled", startDateTime: start1 }]);
    expect(result.rejected).toEqual([{ id: 2, reason: "boom" }]);
  });
});

describe("updateAppointmentTool — request-shape guards make no calls at all", () => {
  it("requires a non-empty clientId and a positive integer appointmentId", async () => {
    const client = new RecordingClient([row(1)]);
    expect((await updateAppointmentTool("  ", 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache)).rejected)
      .toEqual([{ id: -1, reason: "clientId must be a non-empty string" }]);
    for (const bad of [0, -3, 2.5, "5", null, undefined]) {
      const result = await updateAppointmentTool(CLIENT, bad as any, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].id).toBe(-1);
      expect(result.rejected[0].reason).toContain("not a positive integer");
    }
    expect(client.callCount).toBe(0);
  });

  for (const value of ["cancel", "latecancel", "CANCEL", "explode"]) {
    it(`refuses execute ${value} and makes no call`, async () => {
      const client = new RecordingClient([row(1)]);
      const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, value as any, undefined, undefined, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].id).toBe(-1);
      expect(result.message).toContain("cancelAppointments");
      expect(client.callCount).toBe(0);
    });
  }

  it("refuses applyPayment combined with a reschedule, with no call", async () => {
    const client = new RecordingClient([row(1)]);
    const result = await updateAppointmentTool(CLIENT, 1, undefined, "2030-01-01T10:00:00", undefined, undefined, undefined, undefined, undefined, true, undefined, undefined, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain("cannot be combined with a reschedule");
    expect(client.callCount).toBe(0);
  });
});

describe("updateAppointmentTool — ownership is verified before any write", () => {
  it("looks the appointment up by id and the single ClientId, over a window that reaches both ways", async () => {
    const client = new RecordingClient([row(1)]);
    const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.gets.map((get) => get.url)).toEqual(["/site/sites", "/appointment/staffappointments"]);
    const { params } = client.gets[1];
    expect(params.AppointmentIds).toEqual([1]);
    expect(params.ClientId).toBe(CLIENT);
    expect("ClientIds" in params).toBe(false);
    expect(params.StartDate, "a completed appointment may be annotated, so the window reaches into the past").toBe(siteDateStringPlusDays(new Date(), SANDBOX_SITE_ZONE, -365));
    expect(params.EndDate).toBe(siteDateStringPlusDays(new Date(), SANDBOX_SITE_ZONE, 730));
    expect(client.posts).toHaveLength(1);
  });

  it("reports another client's appointment as not found, without naming the owner", async () => {
    const client = new RecordingClient([row(1, { ClientId: "C-200" })]);
    const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, "overwrite their notes", undefined, undefined, undefined, "complete", undefined, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected).toEqual([{ id: 1, reason: "not found for this client" }]);
    expect(JSON.stringify(result)).not.toContain("C-200");
    expect(client.posts).toHaveLength(0);
  });

  it("compares ClientId as strings, strictly", async () => {
    const numeric = new RecordingClient([row(1, { ClientId: 100 })]);
    expect((await updateAppointmentTool("100", 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, numeric, numeric.cache)).success).toBe(true);
    const prefixClient = new RecordingClient([row(1, { ClientId: 100 })]);
    const prefix = await updateAppointmentTool("10", 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, prefixClient, prefixClient.cache);
    expect(prefix.rejected).toEqual([{ id: 1, reason: "not found for this client" }]);
    expect(prefixClient.posts).toHaveLength(0);
  });

  it("reads ownership off Client.Id when ClientId is absent", async () => {
    const client = new RecordingClient([{ Id: 1, Status: "Booked", StartDateTime: siteLocal(2 * DAY_MS), Client: { Id: CLIENT } }]);
    expect((await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache)).success).toBe(true);
  });

  it("refuses an id the lookup did not return, and one it returned twice", async () => {
    const missing = new RecordingClient([row(1)]);
    expect((await updateAppointmentTool(CLIENT, 9, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, missing, missing.cache)).rejected)
      .toEqual([{ id: 9, reason: "not found for this client" }]);
    expect(missing.posts).toHaveLength(0);

    const twice = new RecordingClient([row(1), row(1)]);
    const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, twice, twice.cache);
    expect(result.rejected[0].reason).toContain("more than once");
    expect(twice.posts).toHaveLength(0);
  });

  it("makes no write when the lookup fails", async () => {
    const client = new RecordingClient([row(1)]);
    const realGet = client.get.bind(client);
    client.get = async <T,>(url: string, config?: AxiosRequestConfig): Promise<T> => {
      if (url === "/site/sites") return realGet<T>(url, config);
      throw new Error("Mindbody API Error: down (Code: 500)");
    };
    const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain("appointment lookup failed");
    expect(client.posts).toHaveLength(0);
  });

  it("fails closed without a site timezone, with no lookup and no write", async () => {
    const client = new RecordingClient([row(1)]);
    client.siteZone = null;
    const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toStartWith("site timezone unavailable:");
    expect(client.dataGets).toHaveLength(0);
    expect(client.posts).toHaveLength(0);
  });
});

describe("updateAppointmentTool — status guards make no writes", () => {
  for (const status of ["None", "Mystery"]) {
    it(`refuses every update, notes included, to an appointment whose status is ${status}`, async () => {
      const client = new RecordingClient([row(1, { Status: status })]);
      const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, "a note", undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].reason).toContain(status);
      expect(client.posts).toHaveLength(0);
    });
  }

  for (const status of ["Cancelled", "LateCancelled"]) {
    it(`refuses every update to a ${status} appointment`, async () => {
      const client = new RecordingClient([row(1, { Status: status })]);
      const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, "a note", undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].reason).toContain(`appointment status is ${status}, which is final`);
      expect(client.posts).toHaveLength(0);
    });
  }

  for (const status of ["Completed", "NoShow"]) {
    it(`refuses every execute on a ${status} appointment, confirm/unconfirm included (#101), but still allows a note`, async () => {
      for (const verb of ["confirm", "unconfirm", "arrive", "unarrive", "complete"]) {
        const client = new RecordingClient([row(1, { Status: status })]);
        const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, verb as any, undefined, undefined, client, client.cache);
        expect(result.success).toBe(false);
        expect(result.rejected[0].reason).toContain(`appointment status is ${status}, which has settled`);
        expect(client.posts).toHaveLength(0);
      }

      const noted = new RecordingClient([row(1, { Status: status })]);
      const ok = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, "late note", undefined, undefined, undefined, undefined, undefined, undefined, noted, noted.cache);
      expect(ok.success).toBe(true);
      expect(noted.posts).toHaveLength(1);
    });

    it(`refuses applyPayment, a reschedule and a session type change on a ${status} appointment`, async () => {
      const paid = new RecordingClient([row(1, { Status: status })]);
      const paidResult = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true, undefined, undefined, undefined, paid, paid.cache);
      expect(paidResult.success).toBe(false);
      expect(paidResult.rejected[0].reason).toContain("a payment cannot be applied");
      expect(paid.posts).toHaveLength(0);

      const moved = new RecordingClient([row(1, { Status: status })]);
      const movedResult = await updateAppointmentTool(CLIENT, 1, undefined, siteLocal(3 * DAY_MS), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, moved, moved.cache);
      expect(movedResult.success).toBe(false);
      expect(movedResult.rejected[0].reason).toContain("cannot be rescheduled");
      expect(moved.posts).toHaveLength(0);

      const retyped = new RecordingClient([row(1, { Status: status })]);
      const retypedResult = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 42, undefined, retyped, retyped.cache);
      expect(retypedResult.success).toBe(false);
      expect(retypedResult.rejected[0].reason).toContain("session type cannot be changed");
      expect(retyped.posts).toHaveLength(0);
    });
  }
});

describe("updateAppointmentTool — the complete guard uses the SITE's zone", () => {
  it("refuses to complete an appointment that has not started, and allows one that has", async () => {
    const future = new RecordingClient([row(1, { StartDateTime: siteLocal(2 * DAY_MS) })]);
    const refused = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "complete", undefined, undefined, future, future.cache);
    expect(refused.success).toBe(false);
    expect(refused.rejected[0].reason).toContain("needs the appointment to have started");
    expect(future.posts).toHaveLength(0);

    const started = new RecordingClient([row(2, { StartDateTime: siteLocal(-2 * HOUR_MS) })]);
    const allowed = await updateAppointmentTool(CLIENT, 2, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "complete", undefined, undefined, started, started.cache);
    expect(allowed.success).toBe(true);
    expect(started.posts[0].data.Execute).toBe("complete");
  });

  for (const processTz of ["Asia/Hong_Kong", "America/Los_Angeles"]) {
    for (const siteTz of ["America/Los_Angeles", "Asia/Hong_Kong"]) {
      it(`process TZ=${processTz}, site ${siteTz}: the same instant decides it either way`, async () => {
        await withProcessTz(processTz, async () => {
          const notYet = new RecordingClient([row(1, { StartDateTime: siteLocal(2 * HOUR_MS, siteTz) })]);
          notYet.siteZone = siteTz;
          expect((await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "complete", undefined, undefined, notYet, notYet.cache)).success).toBe(false);
          expect(notYet.posts).toHaveLength(0);

          const underway = new RecordingClient([row(2, { StartDateTime: siteLocal(-2 * HOUR_MS, siteTz) })]);
          underway.siteZone = siteTz;
          expect((await updateAppointmentTool(CLIENT, 2, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "complete", undefined, undefined, underway, underway.cache)).success).toBe(true);
          expect(underway.posts).toHaveLength(1);
        });
      });
    }
  }

  it("refuses an unparseable start time rather than comparing it", async () => {
    const client = new RecordingClient([row(1, { StartDateTime: "not a date" })]);
    const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "complete", undefined, undefined, client, client.cache);
    expect(result.rejected[0].reason).toBe("appointment start time could not be parsed");
    expect(client.posts).toHaveLength(0);
  });

  it("does not time-gate arrive: a future booking can still be checked in", async () => {
    const client = new RecordingClient([row(1, { StartDateTime: siteLocal(6 * DAY_MS) })]);
    const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "arrive", undefined, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts[0].data.Execute).toBe("arrive");
  });

  it("does not time-gate a reschedule or a confirm of a future booking", async () => {
    const client = new RecordingClient([row(1)]);
    const result = await updateAppointmentTool(CLIENT, 1, undefined, siteLocal(4 * DAY_MS), undefined, undefined, undefined, undefined, false, undefined, "confirm", undefined, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts[0].data.StartDateTime).toBe(siteLocal(4 * DAY_MS));
  });
});

describe("updateAppointmentTool — the write", () => {
  const updated = () => ({ Appointment: { Id: 5, Status: "Arrived", StartDateTime: "s", EndDateTime: "e", Staff: { Name: "Ada" } } });

  it("sends exactly the given fields and never ExecutePayment", async () => {
    const client = new RecordingClient([row(5)], updated);
    const result = await updateAppointmentTool(CLIENT, 5, 42, undefined, undefined, undefined, "n", true, true, true, "arrive", undefined, undefined, client, client.cache);
    expect(result.success).toBe(true);
    expect(result.rejected).toEqual([]);
    expect(result.appointment?.status).toBe("Arrived");
    expect(client.posts).toHaveLength(1);
    expect(client.posts[0].data).toEqual({
      AppointmentId: 5,
      StaffId: 42,
      Notes: "n",
      Execute: "arrive",
      SendEmail: true,
      ApplyPayment: true,
    });
    expect("ExecutePayment" in client.posts[0].data).toBe(false);
  });

  it("omits Execute when not given", async () => {
    const client = new RecordingClient([row(5)], updated);
    await updateAppointmentTool(CLIENT, 5, 42, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
    expect(client.posts[0].data.Execute).toBeUndefined();
  });

  it("B152: reports success and asks for a lookup when Mindbody sends no appointment details", async () => {
    for (const reply of [{}, { Appointment: null }, null]) {
      const client = new RecordingClient([row(5)], () => reply);
      const result = await updateAppointmentTool(CLIENT, 5, undefined, undefined, undefined, undefined, "n", undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
      expect(result.success).toBe(true);
      expect(result.rejected).toEqual([]);
      expect("appointment" in result).toBe(false);
      expect(result.message).toContain("sent no appointment details");
      expect(result.message).toContain("Do not repeat the update yet");
      expect(result.message).toContain("getStaffAppointments");
      expect(client.posts).toHaveLength(1);
    }
  });

  it("B152: treats an appointment without a positive integer Id as no appointment details", async () => {
    for (const appointment of [{}, { Id: null }, { Id: 0 }, { Id: -1 }, { Id: 1.5 }, { Id: true }, { Id: [1] }, { Id: "1" }, { Status: "Booked" }]) {
      const client = new RecordingClient([row(5)], () => ({ Appointment: appointment }));
      const result = await updateAppointmentTool(CLIENT, 5, undefined, undefined, undefined, undefined, "n", undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
      expect(result.success).toBe(true);
      expect(result.rejected).toEqual([]);
      expect("appointment" in result).toBe(false);
      expect(result.message).toContain("sent no appointment details");
      expect(client.posts).toHaveLength(1);
    }
  });

  it("reports an upstream failure", async () => {
    const client = new RecordingClient([row(5)], () => { throw new Error("Mindbody API Error: nope (Code: 400)"); });
    const result = await updateAppointmentTool(CLIENT, 5, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.message).toContain("nope");
  });
});

describe("updateAppointmentTool — sessionTypeId (issue #29)", () => {
  const changed = (_url: string, data: any) => ({
    Appointment: { Id: data.AppointmentId, Status: "Arrived", SessionTypeId: data.SessionTypeId, StartDateTime: "s", EndDateTime: "e-new", Staff: { Name: "Ada" } },
  });
  const changeType = (client: RecordingClient, sessionTypeId: unknown, applyPayment?: boolean) =>
    updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, applyPayment, undefined, sessionTypeId as any, undefined, client, client.cache);

  it("sends SessionTypeId on an owned Arrived appointment and returns the response's sessionTypeId and endDateTime", async () => {
    const client = new RecordingClient([row(1, { Status: "Arrived" })], changed);
    const result = await changeType(client, 88);
    expect(result.success).toBe(true);
    expect(client.posts).toHaveLength(1);
    expect(client.posts[0].url).toBe("/appointment/updateappointment");
    expect(client.posts[0].data).toEqual({ AppointmentId: 1, SessionTypeId: 88 });
    expect(result.appointment?.sessionTypeId).toBe(88);
    expect(result.appointment?.endDateTime).toBe("e-new");
  });

  for (const status of ["Booked", "Confirmed"]) {
    it(`sends the change on a ${status} appointment`, async () => {
      const client = new RecordingClient([row(1, { Status: status })], changed);
      expect((await changeType(client, 88)).success).toBe(true);
      expect(client.posts[0].data.SessionTypeId).toBe(88);
    });
  }

  for (const status of ["Completed", "NoShow"]) {
    it(`refuses the change on a ${status} appointment before any POST, naming the status`, async () => {
      const client = new RecordingClient([row(1, { Status: status })], changed);
      const result = await changeType(client, 88);
      expect(result.success).toBe(false);
      expect(result.rejected[0].id).toBe(1);
      expect(result.rejected[0].reason).toContain(`appointment status is ${status}`);
      expect(result.rejected[0].reason).toContain("session type");
      expect(client.posts).toHaveLength(0);
    });
  }

  for (const status of ["Cancelled", "LateCancelled"]) {
    it(`refuses the change on a ${status} appointment before any POST`, async () => {
      const client = new RecordingClient([row(1, { Status: status })], changed);
      const result = await changeType(client, 88);
      expect(result.success).toBe(false);
      expect(result.rejected[0].reason).toContain(`appointment status is ${status}, which is final`);
      expect(client.posts).toHaveLength(0);
    });
  }

  it("reports another client's appointment as not found and sends no POST", async () => {
    const client = new RecordingClient([row(1, { ClientId: "C-200", Status: "Arrived" })], changed);
    const result = await changeType(client, 88);
    expect(result.rejected).toEqual([{ id: 1, reason: "not found for this client" }]);
    expect(client.posts).toHaveLength(0);
  });

  for (const bad of [0, -4, 2.5, "88", Number.NaN]) {
    it(`refuses sessionTypeId ${JSON.stringify(bad)} before any request`, async () => {
      const client = new RecordingClient([row(1, { Status: "Arrived" })], changed);
      const result = await changeType(client, bad);
      expect(result.success).toBe(false);
      expect(result.rejected[0].id).toBe(-1);
      expect(result.rejected[0].reason).toContain("sessionTypeId");
      expect(result.rejected[0].reason).toContain("not a positive integer");
      expect(client.callCount).toBe(0);
    });
  }

  it("allows sessionTypeId with applyPayment when the time does not change", async () => {
    const client = new RecordingClient([row(1, { Status: "Arrived" })], changed);
    const result = await changeType(client, 88, true);
    expect(result.success).toBe(true);
    expect(client.posts[0].data).toEqual({ AppointmentId: 1, SessionTypeId: 88, ApplyPayment: true });
  });

  it("returns a Mindbody error (staff not qualified) as success: false with Mindbody's message", async () => {
    const client = new RecordingClient([row(1, { Status: "Arrived" })], () => {
      throw new Error("Mindbody API Error: Staff member is not qualified for this session type (Code: 400)");
    });
    const result = await changeType(client, 88);
    expect(result.success).toBe(false);
    expect(result.message).toContain("Staff member is not qualified for this session type");
    expect(client.posts).toHaveLength(1);
  });

  it("omits SessionTypeId when not given", async () => {
    const client = new RecordingClient([row(1)], changed);
    await changeType(client, undefined);
    expect(client.posts[0].data.SessionTypeId).toBeUndefined();
  });
});

describe("updateAppointmentTool — test (dry run, issue #30)", () => {
  const echoed = (_url: string, data: any) => ({
    Appointment: { Id: data.AppointmentId, Status: "Booked", Notes: data.Notes, StartDateTime: "s", EndDateTime: "e", Staff: { Name: "Ada" } },
  });
  const update = (
    client: RecordingClient,
    opts: { notes?: string; startDateTime?: string; applyPayment?: boolean; test?: unknown }
  ) =>
    updateAppointmentTool(CLIENT, 1, undefined, opts.startDateTime, undefined, undefined, opts.notes, undefined, undefined, opts.applyPayment, undefined, undefined, opts.test as any, client, client.cache);

  it("sends Test: true and labels the result a dry run that saved nothing", async () => {
    const client = new RecordingClient([row(1)], echoed);
    const result = await update(client, { notes: "new note", test: true });
    expect(result.success).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(client.posts).toHaveLength(1);
    expect(client.posts[0].data).toEqual({ AppointmentId: 1, Notes: "new note", Test: true });
    expect(result.message).toContain("Dry run");
    expect(result.message).toContain("saved nothing");
    expect(result.message).not.toMatch(/updated|successfully/i);
    expect(result.appointment, "the echoed appointment is not presented as its new state").toBeUndefined();
  });

  it("omits Test when test is not given, and is not labelled a dry run", async () => {
    const client = new RecordingClient([row(1)], echoed);
    const result = await update(client, { notes: "new note" });
    expect(result.success).toBe(true);
    expect("Test" in client.posts[0].data && client.posts[0].data.Test !== undefined).toBe(false);
    expect(result.dryRun).toBeUndefined();
    expect(result.message).toBe("Appointment updated successfully");
  });

  it("sends Test: false for test: false, never true", async () => {
    const client = new RecordingClient([row(1)], echoed);
    const result = await update(client, { notes: "new note", test: false });
    expect(client.posts[0].data.Test).toBe(false);
    expect(result.dryRun).toBeUndefined();
  });

  for (const bad of ["true", 1, 0, null, {}]) {
    it(`refuses test ${JSON.stringify(bad)} before any request`, async () => {
      const client = new RecordingClient([row(1)], echoed);
      const result = await update(client, { notes: "x", test: bad });
      expect(result.success).toBe(false);
      expect(result.rejected[0].id).toBe(-1);
      expect(result.rejected[0].reason).toContain("is not a boolean");
      expect(result.dryRun).toBeUndefined();
      expect(client.callCount).toBe(0);
    });
  }

  it("refuses a dry run on another client's appointment, with no POST", async () => {
    const client = new RecordingClient([row(1, { ClientId: "C-200" })], echoed);
    const result = await update(client, { notes: "x", test: true });
    expect(result.rejected).toEqual([{ id: 1, reason: "not found for this client" }]);
    expect(result.dryRun).toBeUndefined();
    expect(client.posts).toHaveLength(0);
  });

  it("refuses a dry run on a Cancelled appointment, with no POST", async () => {
    const client = new RecordingClient([row(1, { Status: "Cancelled" })], echoed);
    const result = await update(client, { notes: "x", test: true });
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain("appointment status is Cancelled, which is final");
    expect(client.posts).toHaveLength(0);
  });

  it("refuses a dry run of applyPayment with a reschedule, with no call at all", async () => {
    const client = new RecordingClient([row(1)], echoed);
    const result = await update(client, { startDateTime: "2030-01-01T10:00:00", applyPayment: true, test: true });
    expect(result.success).toBe(false);
    expect(result.rejected[0].reason).toContain("cannot be combined with a reschedule");
    expect(client.callCount).toBe(0);
  });

  it("B153: refuses a dry run with sendEmail or applyPayment, with no call at all", async () => {
    for (const [sendEmail, applyPayment, flag] of [[true, false, "sendEmail"], [false, true, "applyPayment"]] as const) {
      const client = new RecordingClient([row(1)], echoed);
      const result = await updateAppointmentTool(CLIENT, 1, undefined, undefined, undefined, undefined, "note", undefined, sendEmail, applyPayment, undefined, undefined, true, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.rejected[0].reason).toContain(`test cannot be combined with ${flag}`);
      expect(client.callCount).toBe(0);
    }
  });

  it("returns a Mindbody refusal of a dry run as success: false, not a dry-run success", async () => {
    const client = new RecordingClient([row(1)], () => {
      throw new Error("Mindbody API Error: Test mode is not allowed for this endpoint (Code: 400)");
    });
    const result = await update(client, { notes: "x", test: true });
    expect(result.success).toBe(false);
    expect(result.dryRun).toBeUndefined();
    expect(result.message).toContain("Test mode is not allowed");
  });
});

describe("addAppointmentTool", () => {
  const start = "2030-01-01T10:00:00";

  it("never sends ExecutePayment, even when the caller passes it", async () => {
    const client = new RecordingClient([], () => ({ Appointment: { Id: 1, Status: "Booked" } }));
    const result = await addAppointmentTool(CLIENT, 42, 1, 9, start, undefined, undefined, undefined, true, false, undefined, undefined, client);
    expect(result.success).toBe(true);
    expect("ExecutePayment" in client.posts[0].data).toBe(false);
  });

  it("B152: reports success and asks for a lookup when Mindbody sends no appointment details", async () => {
    for (const reply of [{}, { Appointment: null }, null]) {
      const client = new RecordingClient([], () => reply);
      const result = await addAppointmentTool(CLIENT, 42, 1, 9, start, undefined, undefined, undefined, undefined, false, undefined, undefined, client);
      expect(result.success).toBe(true);
      expect("appointment" in result).toBe(false);
      expect(result.message).toContain("sent no appointment details");
      expect(result.message).toContain("Do not repeat the booking yet");
      expect(result.message).toContain("getStaffAppointments");
      expect(client.posts).toHaveLength(1);
    }
  });

  it("B152: treats an appointment without a positive integer Id as no appointment details", async () => {
    for (const appointment of [{}, { Id: null }, { Id: 0 }, { Id: -1 }, { Id: 1.5 }, { Id: true }, { Id: [1] }, { Id: "1" }, { Status: "Booked" }]) {
      const client = new RecordingClient([], () => ({ Appointment: appointment }));
      const result = await addAppointmentTool(CLIENT, 42, 1, 9, start, undefined, undefined, undefined, undefined, false, undefined, undefined, client);
      expect(result.success).toBe(true);
      expect("appointment" in result).toBe(false);
      expect(result.message).toContain("sent no appointment details");
      expect(client.posts).toHaveLength(1);
    }
  });

  it("sends Test: true on a dry run and returns no appointment", async () => {
    const client = new RecordingClient([], () => ({ Appointment: { Id: 1, Status: "Booked" } }));
    const result = await addAppointmentTool(CLIENT, 42, 1, 9, start, undefined, undefined, undefined, undefined, false, false, true, client);
    expect(client.posts).toHaveLength(1);
    expect(client.posts[0].data.Test).toBe(true);
    expect(result).toMatchObject({ success: true, dryRun: true });
    expect("appointment" in result).toBe(false);
    expect(result.message).toContain("saved nothing");
  });

  it("does not send Test on a real booking", async () => {
    const bookedResponseWithIdsAndNoNameObjects = {
      Appointment: {
        Id: 8003,
        Status: "Booked",
        StartDateTime: start,
        EndDateTime: "2030-01-01T11:00:00",
        Duration: 60,
        SessionTypeId: 9,
        LocationId: 1,
      },
    };
    const client = new RecordingClient([], () => bookedResponseWithIdsAndNoNameObjects);
    const result = await addAppointmentTool(CLIENT, 42, 1, 9, start, undefined, undefined, undefined, undefined, false, false, false, client);
    expect("Test" in client.posts[0].data).toBe(false);
    expect(result.appointment?.id).toBe(8003);
    expect(result.dryRun).toBeUndefined();
  });

  it("refuses a non-boolean test, with no POST", async () => {
    const client = new RecordingClient([], () => ({}));
    const result = await addAppointmentTool(CLIENT, 42, 1, 9, start, undefined, undefined, undefined, undefined, false, false, "true" as any, client);
    expect(result.success).toBe(false);
    expect(result.message).toContain("is not a boolean");
    expect(client.posts).toHaveLength(0);
  });

  it("refuses test with sendEmail or applyPayment, with no POST", async () => {
    for (const [sendEmail, applyPayment] of [[true, false], [false, true]]) {
      const client = new RecordingClient([], () => ({}));
      const result = await addAppointmentTool(
        CLIENT, 42, 1, 9, start, undefined, undefined, undefined,
        undefined, sendEmail, applyPayment, true, client
      );
      expect(result.success).toBe(false);
      expect(result.message).toContain("dry run");
      expect(client.posts).toHaveLength(0);
    }
  });

  it("returns a Mindbody refusal of a dry run as success: false, not a dry-run success", async () => {
    const client = new RecordingClient([], () => {
      throw new Error("Mindbody API Error: Test mode is not allowed for this endpoint (Code: 400)");
    });
    const result = await addAppointmentTool(CLIENT, 42, 1, 9, start, undefined, undefined, undefined, undefined, false, false, true, client);
    expect(result.success).toBe(false);
    expect(result.dryRun).toBeUndefined();
    expect(result.message).toContain("Test mode is not allowed");
  });
});

describe("getStaffAppointmentCountsTool", () => {
  it("counts by staff member and status, busiest first", async () => {
    const rows = [
      { ...row(1), StaffId: 7, Status: "Completed" },
      { ...row(2), StaffId: 8, Status: "Completed" },
      { ...row(3), StaffId: 8, Status: "Cancelled" },
    ];
    const client = new RecordingClient(rows);
    const result = await getStaffAppointmentCountsTool([], undefined, "2030-01-01", "2030-01-31", undefined, undefined, client, client.cache);
    expect(result.totalAppointments).toBe(3);
    expect(result.byStaff.map((s) => [s.staffId, s.total, s.byStatus])).toEqual([
      [8, 2, { Completed: 1, Cancelled: 1 }],
      [7, 1, { Completed: 1 }],
    ]);
  });
});

describe("getStaffAppointmentsTool", () => {
  it("sends the single, spec-defined ClientId", async () => {
    const client = new RecordingClient([row(1)]);
    const result = await getStaffAppointmentsTool([42], undefined, "2030-01-01", "2030-01-02", undefined, CLIENT, client, client.cache);
    expect(result.appointments).toHaveLength(1);
    expect(client.gets[0].params.ClientId).toBe(CLIENT);
    expect("ClientIds" in client.gets[0].params).toBe(false);
  });

  it("passes explicit dates through unchanged without looking up the site", async () => {
    const client = new RecordingClient([]);
    await getStaffAppointmentsTool([42], undefined, "2030-01-01", "2030-01-02", undefined, undefined, client, client.cache);
    expect(client.siteGets).toHaveLength(0);
    expect(client.dataGets[0].params.StartDate).toBe("2030-01-01");
    expect(client.dataGets[0].params.EndDate).toBe("2030-01-02");
  });

  for (const processTz of ["Asia/Hong_Kong", "America/Los_Angeles", "UTC"]) {
    it(`defaults to the site's today .. today+7 under process TZ=${processTz}`, async () => {
      await withProcessTz(processTz, async () => {
        const client = new RecordingClient([]);
        await getStaffAppointmentsTool([42], undefined, undefined, undefined, undefined, undefined, client, client.cache);
        expect(client.siteGets).toHaveLength(1);
        expect(client.dataGets[0].params.StartDate).toBe(siteDateString(new Date(), SANDBOX_SITE_ZONE));
        expect(client.dataGets[0].params.EndDate).toBe(siteDateStringPlusDays(new Date(), SANDBOX_SITE_ZONE, 7));
      });
    });
  }

  it("falls back to UTC dates (with one warning) when the site zone is unavailable, and still reads", async () => {
    const savedEnv = process.env[SITE_TIMEZONE_ENV];
    delete process.env[SITE_TIMEZONE_ENV];
    resetSiteTimeWarningForTests();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const client = new RecordingClient([row(1)]);
      client.siteZone = null;
      const result = await getStaffAppointmentsTool([42], undefined, undefined, undefined, undefined, undefined, client, client.cache);
      expect(result.appointments).toHaveLength(1);
      expect(client.dataGets[0].params.StartDate).toBe(siteDateString(new Date(), "UTC"));
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      if (savedEnv === undefined) delete process.env[SITE_TIMEZONE_ENV];
      else process.env[SITE_TIMEZONE_ENV] = savedEnv;
    }
  });

  it("is rejected by the spec validator if the plural ClientIds is sent", async () => {
    const client = new RecordingClient([]);
    await expect(client.get("/appointment/staffappointments", { params: { ClientIds: [CLIENT] } })).rejects.toThrow(
      'Unrecognised query parameter "ClientIds"'
    );
  });
});

describe("checkoutShoppingCartTool — appointment reconciliation", () => {
  const cart = (appointments: unknown) => ({
    ShoppingCart: { Id: "c", CartItems: [{ Id: 501, Name: "Pack", UnitPrice: 1, Quantity: 1, Appointments: appointments }] },
    Appointments: [{ Id: 9001, Status: "Booked", StartDateTime: "s", EndDateTime: "e" }],
  });

  it("sends AppointmentIds on the item wrapper and maps reconciled appointments", async () => {
    const client = new RecordingClient([row(9001)], () => cart([{ Id: 9001, Status: "Booked" }]));
    const result = await checkoutShoppingCartTool(
      CLIENT,
      [{ item: { type: "Service", metadata: { id: 501 } }, quantity: 1, appointmentIds: [9001] }],
      [{ type: "Cash", metadata: { amount: 1 } }],
      false, undefined, false, undefined, client, client.cache
    );
    expect(result.success).toBe(true);
    expect(client.posts[0].data.Items[0].AppointmentIds).toEqual([9001]);
    expect(result.shoppingCart?.items[0].appointments).toEqual([9001]);
    expect(result.appointments?.[0]).toMatchObject({ id: 9001, status: "Booked", startDateTime: "s" });
  });

  it("accepts reconciled appointments returned as bare ids", async () => {
    const client = new RecordingClient([row(9001), row(9002)], () => cart([9001, 9002]));
    const result = await checkoutShoppingCartTool(CLIENT, [{ item: { type: "Service", metadata: { id: 501 } }, quantity: 1, appointmentIds: [9001, 9002] }], [], false, undefined, false, undefined, client, client.cache);
    expect(result.shoppingCart?.items[0].appointments).toEqual([9001, 9002]);
  });

  it("omits AppointmentIds and item appointments when none are involved", async () => {
    const client = new RecordingClient([], () => cart(undefined));
    const result = await checkoutShoppingCartTool(CLIENT, [{ item: { type: "Service", metadata: { id: 501 } }, quantity: 1 }], [], false, undefined, false, undefined, client);
    expect("AppointmentIds" in client.posts[0].data.Items[0]).toBe(false);
    expect("appointments" in (result.shoppingCart?.items[0] ?? {})).toBe(false);
  });
});

class FixedResponseClient implements IMindbodyClient {
  readonly gets: Array<{ url: string; params: Record<string, unknown> }> = [];
  constructor(private readonly response: unknown) {}
  async request<T>(): Promise<T> {
    throw new Error("request() is not used by this tool");
  }
  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    this.gets.push({ url, params: config?.params ?? {} });
    return this.response as T;
  }
  async post<T>(): Promise<T> {
    throw new Error("post() is not used by this tool");
  }
}

describe("getActiveSessionTimesTool", () => {
  const sandboxResponseShape = {
    PaginationResponse: { RequestedLimit: 100, RequestedOffset: 0, PageSize: 3, TotalResults: 3 },
    ActiveSessionTimes: ["06:00:00", "06:30:00", "07:00:00"],
    SessionTypeActiveSessionTimes: [
      { SessionTypeId: 23, ActiveSessionTimes: ["06:00:00", "06:30:00"] },
      { SessionTypeId: 24, ActiveSessionTimes: ["07:00:00"] },
    ],
  };

  it("maps the plain time strings overall and per session type", async () => {
    const client = new FixedResponseClient(sandboxResponseShape);
    const result = await getActiveSessionTimesTool("Appointment", [23, 24], undefined, undefined, client);
    expect(result).toEqual({
      activeTimes: ["06:00:00", "06:30:00", "07:00:00"],
      bySessionType: [
        { sessionTypeId: 23, activeTimes: ["06:00:00", "06:30:00"] },
        { sessionTypeId: 24, activeTimes: ["07:00:00"] },
      ],
      totalActiveTimes: 3,
    });
    expect(client.gets).toHaveLength(1);
    expect(client.gets[0].url).toBe("/appointment/activesessiontimes");
  });

  it("sends only the documented query params and never a Days filter, defaulting ScheduleType to All", async () => {
    const client = new FixedResponseClient(sandboxResponseShape);
    await getActiveSessionTimesTool(undefined, [23], "06:00:00", "09:00:00", client);
    expect(client.gets[0].params).toEqual({
      ScheduleType: "All",
      SessionTypeIds: [23],
      StartTime: "06:00:00",
      EndTime: "09:00:00",
      Limit: 200,
      Offset: 0,
    });
    expect("Days" in client.gets[0].params).toBe(false);
  });

  it("passes spec validation, and the validator rejects the Days filter it used to send (the sandbox silently ignored it, C-3)", async () => {
    const validator = new SpecValidatingClient(spec, sandboxResponseShape);
    const result = await getActiveSessionTimesTool("Class", [23], "06:00:00", "09:00:00", validator);
    expect(result.totalActiveTimes).toBe(3);
    await expect(
      new SpecValidatingClient(spec, sandboxResponseShape).get("/appointment/activesessiontimes", { params: { Days: ["Monday"] } })
    ).rejects.toThrow(SpecValidationError);
    await expect(
      new SpecValidatingClient(spec, sandboxResponseShape).get("/appointment/activesessiontimes", { params: { Days: ["Monday"] } })
    ).rejects.toThrow('Unrecognised query parameter "Days"');
  });

  it("returns empty lists when the response omits both arrays", async () => {
    const client = new FixedResponseClient({ PaginationResponse: { TotalResults: 0 } });
    const result = await getActiveSessionTimesTool(undefined, undefined, undefined, undefined, client);
    expect(result).toEqual({ activeTimes: [], bySessionType: [], totalActiveTimes: 0 });
  });

  it("drops non-string entries rather than emitting them", async () => {
    const client = new FixedResponseClient({
      PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: 3, TotalResults: 3 },
      ActiveSessionTimes: ["06:00:00", { Id: 1 }, null],
      SessionTypeActiveSessionTimes: [{ SessionTypeId: 23, ActiveSessionTimes: ["06:00:00", 7] }, { SessionTypeId: 24 }],
    });
    const result = await getActiveSessionTimesTool(undefined, undefined, undefined, undefined, client);
    expect(result).toEqual({
      activeTimes: ["06:00:00"],
      bySessionType: [
        { sessionTypeId: 23, activeTimes: ["06:00:00"] },
        { sessionTypeId: 24, activeTimes: [] },
      ],
      totalActiveTimes: 1,
    });
  });

  it("D-1: pages over ActiveSessionTimes and merges SessionTypeActiveSessionTimes by SessionTypeId across pages", async () => {
    const pages = [
      {
        PaginationResponse: { RequestedLimit: 2, RequestedOffset: 0, PageSize: 2, TotalResults: 4 },
        ActiveSessionTimes: ["06:00:00", "06:30:00"],
        SessionTypeActiveSessionTimes: [{ SessionTypeId: 23, ActiveSessionTimes: ["06:00:00", "06:30:00"] }],
      },
      {
        PaginationResponse: { RequestedLimit: 2, RequestedOffset: 2, PageSize: 2, TotalResults: 4 },
        ActiveSessionTimes: ["07:00:00", "07:30:00"],
        SessionTypeActiveSessionTimes: [
          { SessionTypeId: 23, ActiveSessionTimes: ["06:30:00", "07:00:00"] },
          { SessionTypeId: 24, ActiveSessionTimes: ["07:30:00"] },
        ],
      },
    ];
    const offsets: unknown[] = [];
    const client: IMindbodyClient = {
      request: async () => { throw new Error("unused"); },
      get: async <T,>(_url: string, config?: AxiosRequestConfig): Promise<T> => {
        offsets.push(config?.params?.Offset);
        return (pages[Number(config?.params?.Offset) / 2] ?? { ActiveSessionTimes: [] }) as T;
      },
      post: async () => { throw new Error("unused"); },
    };
    const result = await getActiveSessionTimesTool("Appointment", [23, 24], undefined, undefined, client);
    expect(offsets).toEqual([0, 2]);
    expect(result, "a page-one-only read would lose 07:00:00; a naive concatenation would emit type 23 and 06:30:00 twice").toEqual({
      activeTimes: ["06:00:00", "06:30:00", "07:00:00", "07:30:00"],
      bySessionType: [
        { sessionTypeId: 23, activeTimes: ["06:00:00", "06:30:00", "07:00:00"] },
        { sessionTypeId: 24, activeTimes: ["07:30:00"] },
      ],
      totalActiveTimes: 4,
    });
  });

  it("propagates an API failure", async () => {
    const client: IMindbodyClient = {
      request: async () => { throw new Error("unused"); },
      get: async () => { throw new Error("Mindbody API Error: boom (Code: InternalError)"); },
      post: async () => { throw new Error("unused"); },
    };
    await expect(getActiveSessionTimesTool(undefined, undefined, undefined, undefined, client)).rejects.toThrow("boom");
  });
});

class RecordingValidatingClient implements IMindbodyClient {
  readonly gets: Array<{ url: string; params: Record<string, unknown> }> = [];
  readonly posts: Array<{ url: string; data: any }> = [];
  readonly cache = new SimpleCache(5);
  private readonly validator: SpecValidatingClient;

  constructor(fixture: unknown) {
    this.validator = new SpecValidatingClient(spec, fixture);
  }

  async request<T>(): Promise<T> {
    throw new Error("request() is not used by these tools");
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.validator.get<T>(url, config);
    this.gets.push({ url, params: config?.params ?? {} });
    return response;
  }

  async post<T>(url: string, data?: any): Promise<T> {
    const response = await this.validator.post<T>(url, data);
    this.posts.push({ url, data });
    return response;
  }

  get dataGets() {
    return this.gets.filter((get) => get.url !== "/site/sites");
  }
}

const CATALOGUES = {
  SessionTypes: [{ Id: 9, Name: "Personal Training", DefaultTimeLength: 60, NumDeducted: 1 }],
  Locations: [{ Id: 1, Name: "Main Studio" }],
  StaffMembers: [{ Id: 42, Name: "Ada Lovelace", FirstName: "Ada", LastName: "Lovelace", DisplayName: "Ada Lovelace" }],
};

const APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED = {
  GenderPreference: "None",
  Duration: 60,
  ProviderId: "prov-1",
  Id: 8001,
  Status: "Confirmed",
  StartDateTime: "2026-03-05T10:00:00",
  EndDateTime: "2026-03-05T11:00:00",
  Notes: "Bring a mat",
  StaffRequested: true,
  ProgramId: 12,
  SessionTypeId: 9,
  LocationId: 1,
  StaffId: 42,
  Staff: { Id: 42, FirstName: "Ada", LastName: "Lovelace", DisplayName: "Ada Lovelace" },
  ClientId: "c-1001",
  FirstAppointment: false,
  IsWaitlist: false,
  WaitlistEntryId: 0,
  ClientServiceId: 100234199,
  Resources: [{ Id: 7, Name: "Mat" }],
  AddOns: [],
  OnlineDescription: null,
};

const EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP = { startDate: "2026-03-05", endDate: "2026-03-06" } as const;

describe("getStaffAppointmentsTool — maps the spec's Appointment model (C-1)", () => {
  function appointmentsFixture(rows: unknown[]) {
    return {
      ...CATALOGUES,
      Appointments: rows,
      PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: rows.length, TotalResults: rows.length },
    };
  }

  it("resolves session type and location names from the catalogues and reports the client by id alone", async () => {
    const client = new RecordingValidatingClient(appointmentsFixture([APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED]));
    const result = await getStaffAppointmentsTool(
      [42], [1], EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, undefined, undefined, client, client.cache
    );

    expect(result).toEqual({
      appointments: [
        {
          id: 8001,
          status: "Confirmed",
          staffId: 42,
          staffName: "Ada Lovelace",
          sessionTypeId: 9,
          sessionTypeName: "Personal Training",
          locationId: 1,
          locationName: "Main Studio",
          startDateTime: "2026-03-05T10:00:00",
          endDateTime: "2026-03-05T11:00:00",
          clientId: "c-1001",
          notes: "Bring a mat",
          staffRequested: true,
          providerId: "prov-1",
          duration: 60,
          confirmed: true,
          firstAppointment: false,
          clientServiceId: 100234199,
          resources: [{ id: 7, name: "Mat" }],
        },
      ],
      totalAppointments: 1,
    });

    const [appointment] = result.appointments;
    expect(appointment.clientId).toBe("c-1001");
    for (const dropped of ["clientName", "clientEmail", "clientPhone"]) {
      expect(dropped in appointment, "Appointment carries ClientId and nothing else about the client").toBe(false);
    }
  });

  it("reads both catalogues through the documented, paged endpoints", async () => {
    const client = new RecordingValidatingClient(appointmentsFixture([APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED]));
    await getStaffAppointmentsTool([42], [1], EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, undefined, undefined, client, client.cache);

    expect(client.gets.map((get) => get.url).sort()).toEqual([
      "/appointment/staffappointments",
      "/site/locations",
      "/site/sessiontypes",
    ]);
    expect(client.gets.find((get) => get.url === "/site/sessiontypes")?.params).toEqual({ Limit: 200, Offset: 0 });
    expect(client.gets.find((get) => get.url === "/site/locations")?.params).toEqual({ Limit: 200, Offset: 0 });
    expect(client.dataGets[0].params, "only spec-defined query parameters: the validator throws on anything else").toEqual({
      StaffIds: [42],
      LocationIds: [1],
      StartDate: EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate,
      EndDate: EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate,
      Limit: 200,
      Offset: 0,
    });
  });

  it("leaves clientServiceId undefined when no client service pays for the appointment", async () => {
    const unpaid = [0, null, undefined].map((clientServiceId, index) => ({
      ...APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED,
      Id: 9100 + index,
      ClientServiceId: clientServiceId,
    }));
    const client = new RecordingValidatingClient(appointmentsFixture(unpaid));
    const result = await getStaffAppointmentsTool([42], undefined, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, undefined, undefined, client, client.cache);
    expect(result.appointments.map((appointment) => appointment.clientServiceId)).toEqual([undefined, undefined, undefined]);
  });

  it("derives `confirmed` from Status; there is no Confirmed flag to read", async () => {
    const statuses = ["Booked", "Confirmed", "Arrived", "Completed", "NoShow", "Cancelled"];
    const client = new RecordingValidatingClient(
      appointmentsFixture(statuses.map((status, index) => ({ ...APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED, Id: 9000 + index, Status: status })))
    );
    const result = await getStaffAppointmentsTool([42], undefined, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, undefined, undefined, client, client.cache);
    expect(result.appointments.map((appointment) => appointment.confirmed)).toEqual([
      false,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("prefers DisplayName, falls back to first + last, and reports undefined — never '' — when neither is there", async () => {
    const { StaffId: _droppedStaffId, Staff: _droppedStaff, ...withoutStaff } = APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED;
    const client = new RecordingValidatingClient(
      appointmentsFixture([
        { ...APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED, Id: 1, Staff: { Id: 42, FirstName: "Ada", LastName: "Lovelace" } },
        { ...APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED, Id: 2, Staff: { Id: 42, FirstName: "Ada" } },
        { ...APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED, Id: 3, Staff: { Id: 42, DisplayName: "  Ada L.  " } },
        { ...APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED, Id: 4, Staff: { Id: 42 } },
        { ...withoutStaff, Id: 5 },
      ])
    );
    const result = await getStaffAppointmentsTool([42], undefined, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, undefined, undefined, client, client.cache);
    expect(result.appointments.map((appointment) => appointment.staffName)).toEqual([
      "Ada Lovelace",
      "Ada",
      "Ada L.",
      undefined,
      undefined,
    ]);
    expect(result.appointments.map((appointment) => appointment.staffId), "StaffId falls back to the embedded Staff.Id").toEqual([42, 42, 42, 42, undefined]);
  });

  it("leaves the names undefined when a catalogue does not contain the id, and still reports the id", async () => {
    const client = new RecordingValidatingClient(
      appointmentsFixture([{ ...APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED, SessionTypeId: 777, LocationId: 888 }])
    );
    const result = await getStaffAppointmentsTool([42], undefined, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, undefined, undefined, client, client.cache);
    const [appointment] = result.appointments;
    expect(appointment.sessionTypeId).toBe(777);
    expect(appointment.locationId).toBe(888);
    expect(appointment.sessionTypeName).toBeUndefined();
    expect(appointment.locationName).toBeUndefined();
  });

  it("still returns the appointments when a catalogue read fails", async () => {
    const client = new RecordingValidatingClient(appointmentsFixture([APPOINTMENT_ROW_WITH_ONLY_SPEC_KEYS_NO_CLIENT_SESSIONTYPE_LOCATION_OR_CONFIRMED]));
    const validated = client.get.bind(client);
    client.get = async <T,>(url: string, config?: AxiosRequestConfig): Promise<T> => {
      if (url === "/site/locations") throw new Error("Mindbody API Error: locations down (Code: 500)");
      return validated<T>(url, config);
    };
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await getStaffAppointmentsTool([42], undefined, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, undefined, undefined, client, client.cache);
      expect(result.appointments).toHaveLength(1);
      expect(result.appointments[0].sessionTypeName).toBe("Personal Training");
      expect(result.appointments[0].locationName).toBeUndefined();
      expect(result.appointments[0].locationId).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("addAppointmentTool — maps the spec's Appointment model (C-2)", () => {
  const bookedResponseWithIdsAndNoNameObjects = {
    Appointment: {
      Id: 8003,
      Status: "Booked",
      StartDateTime: "2026-03-06T09:00:00",
      EndDateTime: "2026-03-06T10:00:00",
      Duration: 60,
      StaffId: 42,
      Staff: { Id: 42, FirstName: "Ada", LastName: "Lovelace", DisplayName: "Ada Lovelace" },
      SessionTypeId: 9,
      LocationId: 1,
      ClientId: "c-1001",
    },
    Message: "Appointment created for Grace",
  };

  it("returns sessionTypeId and locationId, because the response carries no names", async () => {
    const client = new RecordingValidatingClient(bookedResponseWithIdsAndNoNameObjects);
    const result = await addAppointmentTool(
      "c-1001", 42, 1, 9, "2026-03-06T09:00:00", undefined, undefined, undefined, undefined, false, undefined, undefined, client
    );

    expect(result).toEqual({
      success: true,
      appointment: {
        id: 8003,
        status: "Booked",
        startDateTime: "2026-03-06T09:00:00",
        endDateTime: "2026-03-06T10:00:00",
        duration: 60,
        staffName: "Ada Lovelace",
        sessionTypeId: 9,
        locationId: 1,
      },
      message: "Appointment created for Grace",
    });
    for (const dropped of ["sessionTypeName", "locationName"]) {
      expect(dropped in (result.appointment ?? {})).toBe(false);
    }
    expect(client.gets, "no catalogue read: the tool echoes the ids the caller sent").toHaveLength(0);
  });

  it("reads the staff name off the embedded Staff and leaves it undefined when the row has none", async () => {
    const rows = [
      { ...bookedResponseWithIdsAndNoNameObjects.Appointment, Id: 1, Staff: { Id: 42, FirstName: "Ada", LastName: "Lovelace" } },
      { ...bookedResponseWithIdsAndNoNameObjects.Appointment, Id: 2, Staff: undefined },
    ];
    for (const [index, appointment] of rows.entries()) {
      const client = new RecordingValidatingClient({ ...bookedResponseWithIdsAndNoNameObjects, Appointment: appointment });
      const result = await addAppointmentTool(
        "c-1001", 42, 1, 9, "2026-03-06T09:00:00", undefined, undefined, undefined, undefined, false, undefined, undefined, client
      );
      expect(result.appointment?.staffName).toBe(index === 0 ? "Ada Lovelace" : undefined);
      expect(result.appointment?.sessionTypeId).toBe(9);
      expect(result.appointment?.locationId).toBe(1);
    }
  });
});

describe("getScheduleItemsTool — emits the spec's three lists (C-4, C-5)", () => {
  function scheduleItemsFixture(staffMembers: unknown[]) {
    return {
      ...CATALOGUES,
      StaffMembers: staffMembers,
      PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: staffMembers.length, TotalResults: staffMembers.length },
    };
  }

  const member = {
    Id: 42,
    Name: "Ada Lovelace",
    FirstName: "Ada",
    LastName: "Lovelace",
    DisplayName: "Ada Lovelace",
    Appointments: [
      {
        Id: 8001,
        Status: "NoShow",
        StartDateTime: "2026-03-05T10:00:00",
        EndDateTime: "2026-03-05T11:00:00",
        SessionTypeId: 9,
        LocationId: 1,
        StaffId: 42,
        ClientId: "c-1001",
      },
    ],
    Availabilities: [
      {
        Id: 5001,
        StartDateTime: "2026-03-05T09:00:00",
        EndDateTime: "2026-03-05T17:00:00",
        BookableEndDateTime: "2026-03-05T16:00:00",
        PrepTime: 15,
        FinishTime: 5,
        IsMasked: false,
        ShowPublic: true,
      },
    ],
    Unavailabilities: [
      { Id: 6001, StartDateTime: "2026-03-05T12:00:00", EndDateTime: "2026-03-05T13:00:00", Description: "Lunch" },
    ],
  };

  it("emits appointments, availabilities and unavailabilities from the three spec lists", async () => {
    const client = new RecordingValidatingClient(scheduleItemsFixture([member]));
    const result = await getScheduleItemsTool([1], [42], EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, false, client, client.cache);

    expect(result).toEqual({
      appointments: [
        {
          id: 8001,
          status: "NoShow",
          staffId: 42,
          staffName: "Ada Lovelace",
          sessionTypeId: 9,
          sessionTypeName: "Personal Training",
          locationId: 1,
          locationName: "Main Studio",
          startDateTime: "2026-03-05T10:00:00",
          endDateTime: "2026-03-05T11:00:00",
        },
      ],
      availabilities: [
        {
          id: 5001,
          staffId: 42,
          staffName: "Ada Lovelace",
          startDateTime: "2026-03-05T09:00:00",
          endDateTime: "2026-03-05T17:00:00",
          bookableEndDateTime: "2026-03-05T16:00:00",
          prepTime: 15,
          finishTime: 5,
          isMasked: false,
          showPublic: true,
        },
      ],
      unavailabilities: [
        {
          id: 6001,
          staffId: 42,
          staffName: "Ada Lovelace",
          startDateTime: "2026-03-05T12:00:00",
          endDateTime: "2026-03-05T13:00:00",
          description: "Lunch",
        },
      ],
      totalItems: 3,
    });
    expect("scheduleItems" in result, "the one flattened row type is gone").toBe(false);
    const [appointment] = result.appointments;
    for (const dropped of ["isAvailable", "isUnavailable"]) {
      expect(dropped in appointment).toBe(false);
    }
  });

  it("sends IgnorePrepFinishTimes, the parameter the spec names, and the request passes validation", async () => {
    const client = new RecordingValidatingClient(scheduleItemsFixture([member]));
    await getScheduleItemsTool([1], [42], EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, true, client, client.cache);
    const request = client.dataGets[0];
    expect(request.url).toBe("/appointment/scheduleitems");
    expect(request.params).toEqual({
      LocationIds: [1],
      StaffIds: [42],
      StartDate: EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate,
      EndDate: EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate,
      IgnorePrepFinishTimes: true,
      Limit: 200,
      Offset: 0,
    });
    expect("IgnorePrepFinishBuffer" in request.params).toBe(false);
  });

  it("the old IgnorePrepFinishBuffer key is rejected by the spec validator", async () => {
    await expect(
      new SpecValidatingClient(spec, {}).get("/appointment/scheduleitems", { params: { IgnorePrepFinishBuffer: true } })
    ).rejects.toThrow(SpecValidationError);
    await expect(
      new SpecValidatingClient(spec, {}).get("/appointment/scheduleitems", { params: { IgnorePrepFinishBuffer: true } })
    ).rejects.toThrow('Unrecognised query parameter "IgnorePrepFinishBuffer"');
    await expect(
      new SpecValidatingClient(spec, {}).get("/appointment/scheduleitems", { params: { IgnorePrepFinishTimes: true, Limit: 200, Offset: 0 } })
    ).resolves.toBeDefined();
  });

  it("emits an empty list for a staff member with none of that kind of item", async () => {
    const client = new RecordingValidatingClient(
      scheduleItemsFixture([member, { Id: 43, Name: "Grace Hopper", FirstName: "Grace", LastName: "Hopper" }])
    );
    const result = await getScheduleItemsTool(undefined, [42, 43], EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, false, client, client.cache);
    expect(result.appointments).toHaveLength(1);
    expect(result.availabilities).toHaveLength(1);
    expect(result.unavailabilities).toHaveLength(1);
    expect(result.totalItems, "B125: three items, not two staff members").toBe(3);
  });

  it("leaves the names undefined when the catalogues do not contain the ids, and still reports the ids", async () => {
    const client = new RecordingValidatingClient(
      scheduleItemsFixture([{ ...member, Appointments: [{ ...member.Appointments[0], SessionTypeId: 777, LocationId: 888 }] }])
    );
    const result = await getScheduleItemsTool(undefined, [42], EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.startDate, EXPLICIT_WINDOW_SO_NO_SITE_LOOKUP.endDate, false, client, client.cache);
    const [appointment] = result.appointments;
    expect(appointment.sessionTypeId).toBe(777);
    expect(appointment.locationId).toBe(888);
    expect(appointment.sessionTypeName).toBeUndefined();
    expect(appointment.locationName).toBeUndefined();
  });
});
