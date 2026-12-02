import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AxiosRequestConfig } from "axios";
import type { IMindbodyClient } from "../src/api/client.js";
import { readFileSync } from "fs";
import { resolve } from "path";
import { SpecValidatingClient, SpecValidationError } from "./spec-validating-client.js";
import {
  getClassesTool,
  getClassDescriptionsTool,
  getClassSchedulesTool,
  getClassVisitsTool,
  getWaitlistEntriesTool,
  addClientToClassTool,
  substituteClassTeacherTool,
  removeClientFromClassTool,
} from "../src/tools/classManagement.js";
import { SimpleCache } from "../src/cache/index.js";
import { LATE_CANCEL_RULES_ENV, LATE_CANCEL_WINDOW_ENV } from "../src/utils/lateCancel.js";
import { epochMsToSiteLocal, resetSiteTimeWarningForTests } from "../src/utils/siteTime.js";

const spec = JSON.parse(
  readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8")
);

function makeClient(fixture: unknown) {
  return new SpecValidatingClient(spec, fixture);
}

function emptyCache() {
  return new SimpleCache(5);
}

// ── Spec-shaped fixtures ─────────────────────────────────────────────────────
// Every field below is a field docs/openapi.json actually defines on the model
// in question; no phantom keys. Catalogue keys are present so the id→name
// lookups in src/tools/lookups.ts resolve.

// C-6: `Class.Substitute`, never `IsSubstitute`.
const classFixture = {
  Classes: [
    {
      Id: 1,
      ClassScheduleId: 7001,
      ClassDescription: { Name: "Vinyasa Flow", Description: "A dynamic class" },
      Staff: { Name: "Jane Doe", FirstName: "Jane", LastName: "Doe" },
      StartDateTime: "2025-06-01T09:00:00",
      EndDateTime: "2025-06-01T10:00:00",
      Location: { Id: 1, Name: "Main Studio" },
      MaxCapacity: 20,
      TotalBooked: 5,
      IsWaitlistAvailable: true,
      IsCanceled: false,
      Substitute: true,
    },
  ],
};

// C-7: `ClassDescription.ImageURL`, never `ImageUrl`.
const classDescriptionFixture = {
  ClassDescriptions: [
    {
      Id: 10,
      Name: "Hot Yoga",
      Description: "Heated room",
      ImageURL: "https://example.invalid/hot.png",
      Prereq: "None",
      Level: { Name: "All Levels" },
    },
  ],
};

// C-8: `AddClientToClassResponse` has only `Visit`.
const addClientToClassFixture = {
  Visit: { Id: 9001, ClassId: 1, ClientId: "c1", ServiceId: null },
};

// C-9: the real `WaitlistEntry` shape — nested `Client` and `ClassSchedule`,
// `RequestDateTime`/`EnrollmentDateForward`, and no position field.
const waitlistFixture = {
  WaitlistEntries: [
    {
      Id: 8001,
      ClassId: 1,
      ClassDate: "2025-06-01T09:00:00",
      ClassSchedule: { Id: 7001, ClassDescription: { Name: "Vinyasa Flow" } },
      Client: { Id: "c1", FirstName: "Bob", LastName: "Smith" },
      EnrollmentDateForward: "2025-05-01T00:00:00",
      RequestDateTime: "2025-05-02T00:00:00",
      VisitRefNo: 0,
      Web: false,
    },
  ],
};

// C-11: `SubstituteTeacherClass` has `Staff` and a boolean `Substitute`; no
// `SubstituteTeacher` object.
const substituteFixture = {
  Class: {
    Id: 1,
    ClassDescription: { Name: "Vinyasa Flow" },
    Staff: { Id: 301, Name: "Sam Replacement", FirstName: "Sam", LastName: "Replacement" },
    Substitute: true,
    StartDateTime: "2025-06-01T09:00:00",
  },
};

// C-12: seven `Day*` booleans and `IsAvailable`.
const classScheduleFixture = {
  ClassSchedules: [
    {
      Id: 5,
      ClassDescription: { Name: "Pilates" },
      Staff: { Name: "Alice" },
      Location: { Name: "Downtown" },
      DaySunday: false,
      DayMonday: true,
      DayTuesday: false,
      DayWednesday: false,
      DayThursday: false,
      DayFriday: false,
      DaySaturday: true,
      IsAvailable: true,
      StartTime: "08:00",
      EndTime: "09:00",
      StartDate: "2025-01-01",
      EndDate: null,
    },
  ],
};

// C-13: a `Visit` carries ids only. `Locations` backs the name lookup.
const classVisitsFixture = {
  Locations: [{ Id: 1, Name: "Uptown" }],
  Class: {
    Id: 42,
    ClassDescription: { Name: "Barre" },
    Staff: { DisplayName: "Sarah" },
    StartDateTime: "2025-06-01T10:00:00",
    EndDateTime: "2025-06-01T11:00:00",
    Location: { Id: 1, Name: "Uptown" },
    Visits: [
      {
        Id: 100,
        ClassId: 42,
        ClientId: "c1",
        ClientUniqueId: 55,
        LocationId: 1,
        StaffId: 301,
        ServiceId: 4001,
        ServiceName: "Drop-in",
        StartDateTime: "2025-06-01T10:00:00",
        EndDateTime: "2025-06-01T11:00:00",
        SignedIn: true,
        WebSignup: false,
        MakeUp: false,
        LateCancelled: false,
      },
    ],
  },
};

// ── C-6: getClasses ──────────────────────────────────────────────────────────

describe("getClassesTool — C-6 Substitute field", () => {
  it("maps Class.Substitute onto `substitute`, not `isSubstitute`", async () => {
    const result = await getClassesTool(
      "2025-06-01", "2025-06-07", undefined, undefined, undefined,
      makeClient(classFixture), emptyCache()
    );
    expect(result.classes).toHaveLength(1);
    expect(result.classes[0].substitute).toBe(true);
    expect("isSubstitute" in result.classes[0]).toBe(false);
  });

  it("reads false when Substitute is false", async () => {
    const result = await getClassesTool(
      "2025-06-01", "2025-06-07", undefined, undefined, undefined,
      makeClient({ Classes: [{ ...classFixture.Classes[0], Substitute: false }] }),
      emptyCache()
    );
    expect(result.classes[0].substitute).toBe(false);
  });

  it("passes validation with valid parameters", async () => {
    const client = makeClient(classFixture);
    const result = await getClassesTool(
      "2025-06-01", "2025-06-07", undefined, undefined, undefined,
      client, emptyCache()
    );
    expect(result.classes[0].name).toBe("Vinyasa Flow");
  });

  it("rejects an unrecognised query parameter at the client boundary", async () => {
    await expect(
      makeClient(classFixture).get("/class/classes", { params: { BogusParam: "oops" } })
    ).rejects.toThrow(SpecValidationError);
  });
});

// ── C-7: getClassDescriptions ────────────────────────────────────────────────

describe("getClassDescriptionsTool — C-7 ImageURL field", () => {
  it("reads ImageURL (not ImageUrl) into imageUrl", async () => {
    const result = await getClassDescriptionsTool(makeClient(classDescriptionFixture), emptyCache());
    expect(result.classTypes).toHaveLength(1);
    expect(result.classTypes[0].imageUrl).toBe("https://example.invalid/hot.png");
  });
});

// ── C-8: addClientToClass ────────────────────────────────────────────────────

describe("addClientToClassTool — C-8 response carries only Visit", () => {
  it("returns visitId and serviceId and drops the phantom payment fields", async () => {
    const result = await addClientToClassTool(
      "c1", 1, false, false, undefined, makeClient(addClientToClassFixture), emptyCache()
    );
    expect(result.success).toBe(true);
    expect(result.visitId).toBe(9001);
    // `ServiceId: null` on the Visit is the "no service was charged" signal; the
    // tool normalises null to undefined so the field is simply absent.
    expect(result.serviceId).toBeUndefined();
    expect("requiresPayment" in result).toBe(false);
    expect("amountDue" in result).toBe(false);
  });

  it("reports serviceId when the visit carries one", async () => {
    const result = await addClientToClassTool(
      "c1", 1, false, false, undefined,
      makeClient({ Visit: { ...addClientToClassFixture.Visit, ServiceId: 4001 } }),
      emptyCache()
    );
    expect(result.serviceId).toBe(4001);
  });

  it("reports success:false when the endpoint throws", async () => {
    const throwing = {
      post: async () => { throw new Error("class full"); },
    } as any;
    const result = await addClientToClassTool("c1", 1, false, false, undefined, throwing, emptyCache());
    expect(result.success).toBe(false);
    expect(result.message).toBe("class full");
  });

  it("sends Test: true only for a dry run, and reports no visitId", async () => {
    let body: any;
    const recording = {
      post: async (_url: string, data: any) => {
        body = data;
        return { Visit: { Id: 9001, ClassId: 1, ClientId: "c1" } };
      },
    } as any;

    const dryRun = await addClientToClassTool("c1", 1, false, false, true, recording, emptyCache());
    expect(body).toEqual({
      ClientId: "c1", ClassId: 1, RequirePayment: false, Waitlist: false, Test: true,
    });
    expect(dryRun).toMatchObject({ success: true, dryRun: true });
    expect("visitId" in dryRun).toBe(false);
    expect(dryRun.message).toContain("saved nothing");
  });

  it("does not send Test on a real booking", async () => {
    let body: any;
    const recording = {
      post: async (_url: string, data: any) => {
        body = data;
        return { Visit: { Id: 9001, ClassId: 1, ClientId: "c1" } };
      },
    } as any;

    const booked = await addClientToClassTool("c1", 1, false, false, false, recording, emptyCache());
    expect("Test" in body).toBe(false);
    expect(booked.visitId).toBe(9001);
    expect(booked.dryRun).toBeUndefined();
  });

  it("refuses a non-boolean test without calling the API", async () => {
    let calls = 0;
    const recording = {
      post: async () => { calls += 1; return {}; },
    } as any;

    const result = await addClientToClassTool("c1", 1, false, false, "true" as any, recording, emptyCache());
    expect(result.success).toBe(false);
    expect(result.message).toContain("is not a boolean");
    expect(calls).toBe(0);
  });
});

// ── C-9 and C-10: getWaitlistEntries ─────────────────────────────────────────

describe("getWaitlistEntriesTool — C-9 nested shape, C-10 filter required", () => {
  it("maps the nested ClassSchedule/Client shape onto className/clientId/clientName", async () => {
    const result = await getWaitlistEntriesTool([7001], undefined, undefined, makeClient(waitlistFixture));
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0];
    expect(entry.id).toBe(8001);
    expect(entry.className).toBe("Vinyasa Flow");
    expect(entry.clientId).toBe("c1");
    expect(entry.clientName).toBe("Bob Smith");
    expect(entry.requestDatetime).toBe("2025-05-02T00:00:00");
    expect(entry.enrollmentDateForward).toBe("2025-05-01T00:00:00");
    expect(entry.classDate).toBe("2025-06-01T09:00:00");
  });

  it("drops the phantom position field", async () => {
    const result = await getWaitlistEntriesTool([7001], undefined, undefined, makeClient(waitlistFixture));
    expect("position" in result.entries[0]).toBe(false);
  });

  it("refuses a call with no filter rather than sending one the endpoint rejects", async () => {
    await expect(getWaitlistEntriesTool(undefined, undefined, undefined, makeClient(waitlistFixture)))
      .rejects.toThrow(/at least one filter/);
  });

  it("refuses empty-array filters too", async () => {
    await expect(getWaitlistEntriesTool([], [], [], makeClient(waitlistFixture)))
      .rejects.toThrow(/at least one filter/);
  });

  it("accepts any single filter", async () => {
    const byClass = await getWaitlistEntriesTool(undefined, [1], undefined, makeClient(waitlistFixture));
    expect(byClass.entries).toHaveLength(1);
    const byClient = await getWaitlistEntriesTool(undefined, undefined, ["c1"], makeClient(waitlistFixture));
    expect(byClient.entries).toHaveLength(1);
  });
});

// ── C-11: substituteClassTeacher ─────────────────────────────────────────────

describe("substituteClassTeacherTool — C-11 request body and response shape", () => {
  it("maps Staff and the Substitute boolean; no SubstituteTeacher object", async () => {
    const result = await substituteClassTeacherTool(1, 301, makeClient(substituteFixture), emptyCache());
    expect(result.success).toBe(true);
    expect(result.updatedClass?.teacherName).toBe("Sam Replacement");
    expect(result.updatedClass?.substitute).toBe(true);
    expect("substituteTeacher" in (result.updatedClass ?? {})).toBe(false);
    expect("originalTeacher" in (result.updatedClass ?? {})).toBe(false);
  });
});

// ── C-12: getClassSchedules ──────────────────────────────────────────────────

describe("getClassSchedulesTool — C-12 day flags and IsAvailable", () => {
  it("builds days[] from the seven booleans and maps IsAvailable", async () => {
    const result = await getClassSchedulesTool([1], undefined, undefined, undefined, makeClient(classScheduleFixture));
    expect(result.schedules).toHaveLength(1);
    expect(result.schedules[0].days).toEqual(["Monday", "Saturday"]);
    expect(result.schedules[0].isAvailable).toBe(true);
    expect(result.schedules[0].className).toBe("Pilates");
  });

  it("drops the phantom dayOfWeek/isActive fields", async () => {
    const result = await getClassSchedulesTool(undefined, undefined, undefined, undefined, makeClient(classScheduleFixture));
    expect("dayOfWeek" in result.schedules[0]).toBe(false);
    expect("isActive" in result.schedules[0]).toBe(false);
  });

  it("sends only spec-defined query parameters", async () => {
    await expect(
      makeClient(classScheduleFixture).get("/class/classschedules", { params: { ClassDescriptionIds: [10] } })
    ).rejects.toThrow(SpecValidationError);
    // The documented SessionTypeIds form passes.
    await expect(
      makeClient(classScheduleFixture).get("/class/classschedules", { params: { SessionTypeIds: [10], Limit: 200, Offset: 0 } })
    ).resolves.toBeDefined();
  });
});

// ── C-13: getClassVisits ─────────────────────────────────────────────────────

describe("getClassVisitsTool — C-13 ids only, no client object", () => {
  it("returns client ids, resolves locationName, and drops name fields", async () => {
    const result = await getClassVisitsTool(42, undefined, makeClient(classVisitsFixture), emptyCache());
    expect(result.totalVisits).toBe(1);
    const visit = result.visits[0];
    expect(visit.clientId).toBe("c1");
    expect(visit.clientUniqueId).toBe(55);
    expect(visit.staffId).toBe(301);
    expect(visit.serviceId).toBe(4001);
    expect(visit.locationName).toBe("Uptown");
    expect("clientFirstName" in visit).toBe(false);
    expect("clientLastName" in visit).toBe(false);
    expect("clientEmail" in visit).toBe(false);
    expect("clientPhone" in visit).toBe(false);
  });

  it("leaves locationName undefined when the location is not in the catalogue", async () => {
    const fixture = {
      ...classVisitsFixture,
      Locations: [],
      Class: {
        ...classVisitsFixture.Class,
        Visits: [{ ...classVisitsFixture.Class.Visits[0], LocationId: 999 }],
      },
    };
    const result = await getClassVisitsTool(42, undefined, makeClient(fixture), emptyCache());
    expect(result.visits[0].locationId).toBe(999);
    expect(result.visits[0].locationName).toBeUndefined();
    expect(result.visits[0].locationName).not.toBe("");
  });

  it("still counts signed-in visits in the summary", async () => {
    const result = await getClassVisitsTool(42, undefined, makeClient(classVisitsFixture), emptyCache());
    expect(result.summary.totalSignedIn).toBe(1);
    expect(result.summary.totalNotSignedIn).toBe(0);
    expect(result.summary.totalLateCancels).toBe(0);
  });
});
// ── removeClientFromClass: lateCancel is bounded to the site window ──────────

const SITE_TZ = "America/Los_Angeles";
const HOUR_MS = 3_600_000;

/** Records every call and validates GET params against docs/openapi.json. */
class RecordingClient implements IMindbodyClient {
  readonly gets: Array<{ url: string; params: Record<string, unknown> }> = [];
  readonly posts: Array<{ url: string; data: any }> = [];
  readonly cache = new SimpleCache(5);
  siteZone: string | null = SITE_TZ;
  classes: any[] = [];
  /** Rows for GET /client/clientschedule: every cancel reads it for the client's seat. */
  visits: any[] = [];
  failClasses = false;
  failSchedule = false;
  private readonly validator = new SpecValidatingClient(spec, {});

  async request<T>(): Promise<T> {
    throw new Error("request() is not used by these tools");
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    await this.validator.get(url, config);
    this.gets.push({ url, params: config?.params ?? {} });
    const page = (key: string, rows: unknown[]) =>
      ({ [key]: rows, PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: rows.length, TotalResults: rows.length } }) as T;
    if (url === "/site/sites") {
      return page("Sites", [{ Id: -99, Name: "Stub", ...(this.siteZone === null ? {} : { TimeZone: this.siteZone }) }]);
    }
    if (url === "/class/classes") {
      if (this.failClasses) throw new Error("classes read timed out");
      const wanted: number[] = config?.params?.ClassIds ?? [];
      return page("Classes", this.classes.filter((cls) => wanted.includes(cls.Id)));
    }
    if (url === "/client/clientschedule") {
      if (this.failSchedule) throw new Error("schedule read timed out");
      return page("Visits", this.visits);
    }
    throw new Error(`unexpected GET ${url}`);
  }

  async post<T>(url: string, data?: any): Promise<T> {
    await this.validator.post(url, data);
    this.posts.push({ url, data });
    return {} as T;
  }
}

function classStartingIn(hours: number, id = 501) {
  return { Id: id, StartDateTime: epochMsToSiteLocal(Date.now() + hours * HOUR_MS, SITE_TZ) };
}

/** A booked VisitWithWaitlistInfo row for client c1 in class 501. */
function bookedVisit(overrides: Record<string, unknown> = {}) {
  return {
    Id: 9001,
    ClassId: 501,
    ClientId: "c1",
    SignedIn: false,
    LateCancelled: false,
    WaitlistInfo: { WaitlistId: null, WaitlistOrderNumber: null },
    ...overrides,
  };
}

/** A client whose class 501 starts in 72 hours and holds one booked visit in it. */
function bookedSeatClient() {
  const client = new RecordingClient();
  client.classes = [classStartingIn(72)];
  client.visits = [bookedVisit()];
  return client;
}

describe("removeClientFromClassTool — lateCancel window", () => {
  beforeEach(() => {
    resetSiteTimeWarningForTests();
    delete process.env[LATE_CANCEL_WINDOW_ENV];
  });
  afterEach(() => delete process.env[LATE_CANCEL_WINDOW_ENV]);

  it("sends LateCancel: true for a class inside the window", async () => {
    const client = new RecordingClient();
    client.classes = [classStartingIn(10)];
    client.visits = [bookedVisit()];
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts).toEqual([
      { url: "/class/removeclientfromclass", data: { ClientId: "c1", ClassId: 501, LateCancel: true, SendEmail: false } },
    ]);
    const [lookup] = client.gets.filter((get) => get.url === "/class/classes");
    expect(lookup.params.ClassIds).toEqual([501]);
  });

  it("refuses a class outside the window with no POST", async () => {
    const client = new RecordingClient();
    client.classes = [classStartingIn(24 * 90)];
    client.visits = [bookedVisit()];
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.message).toContain("outside the site's late-cancel window");
    expect(client.posts).toEqual([]);
  });

  it("refuses with no call at all when the window is unset or invalid", async () => {
    for (const value of [undefined, "nope", "0"]) {
      if (value === undefined) delete process.env[LATE_CANCEL_WINDOW_ENV];
      else process.env[LATE_CANCEL_WINDOW_ENV] = value;
      const client = new RecordingClient();
      client.classes = [classStartingIn(10)];
      const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
      expect(result.success).toBe(false);
      expect(result.message).toContain(LATE_CANCEL_WINDOW_ENV);
      expect(client.gets).toEqual([]);
      expect(client.posts).toEqual([]);
    }
  });

  it("refuses when the site timezone is unavailable, with no POST", async () => {
    const client = new RecordingClient();
    client.siteZone = null;
    client.classes = [classStartingIn(10)];
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.message).toContain("site timezone unavailable");
    expect(client.posts).toEqual([]);
  });

  it("refuses a class that is not found, or returned twice, with no POST", async () => {
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const missing = new RecordingClient();
    const notFound = await removeClientFromClassTool("c1", 501, true, missing, missing.cache);
    expect(notFound.success).toBe(false);
    expect(notFound.message).toContain("was not found");
    expect(missing.posts).toEqual([]);

    const twice = new RecordingClient();
    twice.classes = [classStartingIn(10), classStartingIn(10)];
    const ambiguous = await removeClientFromClassTool("c1", 501, true, twice, twice.cache);
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.message).toContain("more than once");
    expect(twice.posts).toEqual([]);
  });

  it("sends LateCancel: false for a booked future seat when lateCancel is off", async () => {
    const client = bookedSeatClient();
    const result = await removeClientFromClassTool("c1", 501, false, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts).toEqual([
      { url: "/class/removeclientfromclass", data: { ClientId: "c1", ClassId: 501, LateCancel: false, SendEmail: false } },
    ]);
  });
});

describe("removeClientFromClassTool — per-service late-cancel rules (issue #21)", () => {
  const ISSUE_RULES = JSON.stringify([{ serviceId: 10, hours: 2 }, { programId: 3, hours: 24 }]);
  const programClass = (hours: number, programId: number) => ({
    ...classStartingIn(hours),
    ClassDescription: { Program: { Id: programId }, SessionType: { Id: 7 } },
  });
  const visitFor = (productId: number) => ({ Id: 9001, ClassId: 501, ServiceId: 777, ProductId: productId });

  beforeEach(() => {
    resetSiteTimeWarningForTests();
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    process.env[LATE_CANCEL_RULES_ENV] = ISSUE_RULES;
  });
  afterEach(() => {
    delete process.env[LATE_CANCEL_WINDOW_ENV];
    delete process.env[LATE_CANCEL_RULES_ENV];
  });

  it("refuses a ServiceId 10 visit at 10 hours out as outside its 2-hour window, with no POST", async () => {
    const client = new RecordingClient();
    client.classes = [programClass(10, 3)];
    client.visits = [visitFor(10)];
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.message).toContain("more than 2 hour(s)");
    expect(result.message).toContain(`${LATE_CANCEL_RULES_ENV}[0] (serviceId 10)`);
    expect(client.posts).toEqual([]);
    const [schedule] = client.gets.filter((get) => get.url === "/client/clientschedule");
    expect(schedule.params.ClientId).toBe("c1");
  });

  it("allows a ProgramId 3 class at 10 hours out under its 24-hour rule", async () => {
    const client = new RecordingClient();
    client.classes = [programClass(10, 3)];
    client.visits = [visitFor(11)];
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.posts[0].data.LateCancel).toBe(true);
  });

  it("refuses when the paying pricing option cannot be found for a leading serviceId rule", async () => {
    const client = new RecordingClient();
    client.classes = [programClass(10, 3)];
    client.visits = [bookedVisit()];
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result.success).toBe(false);
    expect(result.message).toContain("serviceId is not known");
    expect(client.posts).toEqual([]);
  });

  it("reads the client's schedule even when no rule keys on serviceId, so the seat is checked", async () => {
    process.env[LATE_CANCEL_RULES_ENV] = JSON.stringify([{ programId: 3, hours: 2 }]);
    const client = new RecordingClient();
    client.classes = [programClass(10, 4)];
    client.visits = [bookedVisit()];
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result.success).toBe(true);
    expect(client.gets.some((get) => get.url === "/client/clientschedule")).toBe(true);
  });

  it("refuses every lateCancel with no call on malformed rules; lateCancel: false still cancels", async () => {
    process.env[LATE_CANCEL_RULES_ENV] = "not json";
    const client = new RecordingClient();
    client.classes = [programClass(10, 3)];
    client.visits = [bookedVisit()];
    const refused = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(refused.success).toBe(false);
    expect(refused.message).toContain(`${LATE_CANCEL_RULES_ENV} is invalid: not valid JSON`);
    expect(client.gets).toEqual([]);
    expect(client.posts).toEqual([]);

    const plain = await removeClientFromClassTool("c1", 501, false, client, client.cache);
    expect(plain.success).toBe(true);
    expect(client.posts[0].data.LateCancel).toBe(false);
  });
});

describe("removeClientFromClassTool — late cancel seat guards (issue #102)", () => {
  beforeEach(() => {
    resetSiteTimeWarningForTests();
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
  });
  afterEach(() => delete process.env[LATE_CANCEL_WINDOW_ENV]);

  it("reads the client's schedule and posts a late cancel of a booked seat inside the window", async () => {
    const client = new RecordingClient();
    client.classes = [classStartingIn(10)];
    client.visits = [bookedVisit()];
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
    expect(result).toEqual({ success: true, message: "Successfully cancelled class booking" });
    expect(client.posts).toEqual([
      { url: "/class/removeclientfromclass", data: { ClientId: "c1", ClassId: 501, LateCancel: true, SendEmail: false } },
    ]);
    expect(client.gets.map((get) => get.url)).toContain("/client/clientschedule");
  });

  it("refuses a late cancel with no booked seat for the client, with no POST", async () => {
    const cases: Array<[string, any[], string]> = [
      ["no visit", [], "not found for this client"],
      ["another client's visit", [bookedVisit({ ClientId: "c2" })], "not found for this client"],
      ["a waitlist entry", [bookedVisit({ WaitlistInfo: { WaitlistId: 61, WaitlistOrderNumber: 1 } })], "remove it from the waitlist instead"],
      ["a signed-in visit", [bookedVisit({ SignedIn: true })], "already signed in"],
      ["a late-cancelled visit", [bookedVisit({ LateCancelled: true })], "already late-cancelled"],
      ["two visits", [bookedVisit(), bookedVisit({ Id: 9002 })], "more than one visit"],
    ];
    for (const [label, visits, expected] of cases) {
      const client = new RecordingClient();
      client.classes = [classStartingIn(10)];
      client.visits = visits;
      const result = await removeClientFromClassTool("c1", 501, true, client, client.cache);
      expect(result.success, label).toBe(false);
      expect(result.message, label).toContain("late cancel refused");
      expect(result.message, label).toContain(expected);
      expect(client.posts, label).toEqual([]);
    }
  });
});

describe("removeClientFromClassTool — sendEmail", () => {
  beforeEach(() => {
    resetSiteTimeWarningForTests();
    delete process.env[LATE_CANCEL_WINDOW_ENV];
  });
  afterEach(() => delete process.env[LATE_CANCEL_WINDOW_ENV]);

  it("sends SendEmail: true in exactly one spec-valid POST", async () => {
    // RecordingClient.post runs SpecValidatingClient, so an undocumented
    // body field would throw here rather than pass silently.
    const client = bookedSeatClient();
    const result = await removeClientFromClassTool("c1", 501, false, client, client.cache, true);
    expect(result.success).toBe(true);
    expect(client.posts).toEqual([
      { url: "/class/removeclientfromclass", data: { ClientId: "c1", ClassId: 501, LateCancel: false, SendEmail: true } },
    ]);
  });

  it("defaults SendEmail to false when omitted", async () => {
    const client = bookedSeatClient();
    await removeClientFromClassTool("c1", 501, false, client, client.cache);
    expect(client.posts.map((post) => post.data.SendEmail)).toEqual([false]);
  });

  it("sends nothing, so no email, when the late-cancel guard refuses", async () => {
    const client = new RecordingClient();
    client.classes = [classStartingIn(24 * 90)];
    client.visits = [bookedVisit()];
    process.env[LATE_CANCEL_WINDOW_ENV] = "24";
    const result = await removeClientFromClassTool("c1", 501, true, client, client.cache, true);
    expect(result.success).toBe(false);
    expect(result.message).toContain("outside the site's late-cancel window");
    expect(client.posts).toEqual([]);
  });
});

describe("removeClientFromClassTool — normal cancel guards (issue #102)", () => {
  beforeEach(() => {
    resetSiteTimeWarningForTests();
    delete process.env[LATE_CANCEL_WINDOW_ENV];
  });

  const refusedWithNoPost = async (client: RecordingClient, expected: string) => {
    const result = await removeClientFromClassTool("c1", 501, false, client, client.cache, true);
    expect(result.success).toBe(false);
    expect(result.message).toContain(expected);
    expect(client.posts).toEqual([]);
    return result;
  };

  it("reads the class by id, then the client's schedule for the class's day, then posts the unchanged body and clears the cache", async () => {
    const client = bookedSeatClient();
    client.cache.set("sentinel", 1);
    const result = await removeClientFromClassTool("c1", 501, false, client, client.cache);
    expect(result).toEqual({ success: true, message: "Successfully cancelled class booking" });
    expect(client.posts).toEqual([
      { url: "/class/removeclientfromclass", data: { ClientId: "c1", ClassId: 501, LateCancel: false, SendEmail: false } },
    ]);
    const day = client.classes[0].StartDateTime.slice(0, 10);
    expect(client.gets.map((get) => get.url)).toEqual(["/site/sites", "/class/classes", "/client/clientschedule"]);
    expect(client.gets[1].params.ClassIds).toEqual([501]);
    expect(client.gets[2].params).toMatchObject({ ClientId: "c1", StartDate: day, EndDate: day, IncludeWaitlistEntries: true });
    expect(client.cache.get("sentinel")).toBeNull();
  });

  it("refuses a class that has already started, with no POST", async () => {
    const client = bookedSeatClient();
    client.classes = [classStartingIn(-2)];
    await refusedWithNoPost(client, "has already started");
  });

  it("refuses a class the lookup does not return as upcoming, or returns twice, with no POST", async () => {
    const missing = bookedSeatClient();
    missing.classes = [];
    await refusedWithNoPost(missing, "not found as an upcoming class");
    const twice = bookedSeatClient();
    twice.classes = [classStartingIn(72), classStartingIn(72)];
    await refusedWithNoPost(twice, "more than once");
  });

  it("refuses a signed-in visit, naming sign-in, with no POST", async () => {
    const client = bookedSeatClient();
    client.visits = [bookedVisit({ SignedIn: true })];
    await refusedWithNoPost(client, "already signed in");
  });

  it("refuses an already late-cancelled visit with no POST", async () => {
    const client = bookedSeatClient();
    client.visits = [bookedVisit({ LateCancelled: true })];
    await refusedWithNoPost(client, "already late-cancelled");
  });

  it("refuses a waitlist entry, pointing at waitlist removal, with no POST", async () => {
    const client = bookedSeatClient();
    client.visits = [bookedVisit({ WaitlistInfo: { WaitlistId: 61, WaitlistOrderNumber: 1 } })];
    await refusedWithNoPost(client, "remove it from the waitlist instead");
  });

  it("refuses as not found for this client when the schedule has no visit for the class, or only another client's", async () => {
    const none = bookedSeatClient();
    none.visits = [bookedVisit({ ClassId: 502 })];
    await refusedWithNoPost(none, "not found for this client");
    const foreign = bookedSeatClient();
    foreign.visits = [bookedVisit({ ClientId: "c2" })];
    await refusedWithNoPost(foreign, "not found for this client");
  });

  it("refuses two visits for the same class as ambiguous, with no POST", async () => {
    const client = bookedSeatClient();
    client.visits = [bookedVisit(), bookedVisit({ Id: 9002 })];
    await refusedWithNoPost(client, "more than one visit");
  });

  it("refuses with no POST when the class lookup, the schedule lookup or the site timezone fails", async () => {
    const classes = bookedSeatClient();
    classes.failClasses = true;
    await refusedWithNoPost(classes, "class lookup failed");
    const schedule = bookedSeatClient();
    schedule.failSchedule = true;
    await refusedWithNoPost(schedule, "client schedule lookup failed");
    const zone = bookedSeatClient();
    zone.siteZone = null;
    await refusedWithNoPost(zone, "site timezone unavailable");
    expect(zone.gets.some((get) => get.url === "/class/classes")).toBe(false);
  });
});
