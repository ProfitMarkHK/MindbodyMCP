import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { AxiosRequestConfig } from "axios";
import { SimpleCache } from "../src/cache/index.js";
import { getBookableItemsTool, getScheduleItemsTool, getStaffAppointmentsTool } from "../src/tools/appointmentManagement.js";
import { getClassesTool } from "../src/tools/classManagement.js";
import { getClientVisitsTool } from "../src/tools/clientManagement.js";
import { getClientScheduleTool } from "../src/tools/clientSchedule.js";
import { getClientEnrollmentsTool, getEnrollmentsTool } from "../src/tools/enrollmentManagement.js";
import { getSalesTool } from "../src/tools/salesHistory.js";
import { getTeacherScheduleTool } from "../src/tools/teacherSchedule.js";
import { SpecValidatingClient } from "./spec-validating-client.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));

const EMPTY_SITE_WITH_ONE_TEACHER = {
  Sites: [{ Id: -99, Name: "Stub", TimeZone: "America/Los_Angeles" }],
  StaffMembers: [{ Id: 1, FirstName: "Maria", LastName: "Garcia", Name: "Maria Garcia" }],
  Appointments: [],
  Availabilities: [],
  Classes: [],
  Enrollments: [],
  Sales: [],
  Visits: [],
};

class RecordingClient extends SpecValidatingClient {
  readonly gets: Array<{ url: string; params: Record<string, unknown> }> = [];

  constructor() {
    super(spec, EMPTY_SITE_WITH_ONE_TEACHER);
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    this.gets.push({ url, params: config?.params ?? {} });
    return super.get<T>(url, config);
  }
}

type DatedCall = (start: string | undefined, end: string | undefined, client: RecordingClient, cache: SimpleCache) => Promise<unknown>;

interface DatedTool {
  name: string;
  url: string;
  startParam: string;
  endParam: string;
  sendsTimes: boolean;
  defaultWindow: [start: string, end: string];
  call: DatedCall;
}

const dateOnly = { startParam: "StartDate", endParam: "EndDate", sendsTimes: false };
const classTimes = { startParam: "StartDateTime", endParam: "EndDateTime", sendsTimes: true };

const TOOLS: DatedTool[] = [
  {
    name: "getClasses", url: "/class/classes", ...classTimes,
    defaultWindow: ["2026-12-25T19:00:00", "2027-01-01T19:00:00"],
    call: (start, end, client, cache) => getClassesTool(start, end, undefined, undefined, undefined, client, cache),
  },
  {
    name: "getTeacherSchedule", url: "/class/classes", ...classTimes,
    defaultWindow: ["2026-12-25T00:00:00", "2027-01-01T23:59:59"],
    call: (start, end, client, cache) => getTeacherScheduleTool("Maria Garcia", start, end, client, new SimpleCache(5), cache),
  },
  {
    name: "getStaffAppointments", url: "/appointment/staffappointments", ...dateOnly,
    defaultWindow: ["2026-12-25", "2027-01-01"],
    call: (start, end, client, cache) => getStaffAppointmentsTool(undefined, undefined, start, end, undefined, undefined, client, cache),
  },
  {
    name: "getBookableItems", url: "/appointment/bookableitems", ...dateOnly,
    defaultWindow: ["2026-12-25", "2027-01-01"],
    call: (start, end, client, cache) => getBookableItemsTool([1], undefined, undefined, start, end, undefined, client, cache),
  },
  {
    name: "getScheduleItems", url: "/appointment/scheduleitems", ...dateOnly,
    defaultWindow: ["2026-12-25", "2027-01-01"],
    call: (start, end, client, cache) => getScheduleItemsTool(undefined, undefined, start, end, undefined, client, cache),
  },
  {
    name: "getClientVisits", url: "/client/clientvisits", ...dateOnly,
    defaultWindow: ["2026-11-25", "2026-12-25"],
    call: (start, end, client, cache) => getClientVisitsTool("c-1", start, end, client, cache),
  },
  {
    name: "getClientSchedule", url: "/client/clientschedule", ...dateOnly,
    defaultWindow: ["2026-12-25", "2027-01-24"],
    call: (start, end, client, cache) => getClientScheduleTool("c-1", start, end, client, cache),
  },
  {
    name: "getEnrollments", url: "/enrollment/enrollments", ...dateOnly,
    defaultWindow: ["2026-12-25", "2027-12-25"],
    call: (start, end, client, cache) => getEnrollmentsTool(undefined, undefined, undefined, undefined, undefined, start, end, client, cache),
  },
  {
    name: "getSales", url: "/sale/sales", startParam: "StartSaleDateTime", endParam: "EndSaleDateTime", sendsTimes: true,
    defaultWindow: ["2026-12-01T00:00:00", "2026-12-25T23:59:59"],
    call: (startDate, endDate, client, cache) => getSalesTool({ startDate, endDate }, client, cache),
  },
];

const CLIENT_ENROLLMENTS_KEEPS_ITS_OPEN_ENDED_WINDOW: DatedTool = {
  name: "getClientEnrollments", url: "/client/clientschedule", ...dateOnly,
  defaultWindow: ["2026-12-25", "2027-12-25"],
  call: (start, end, client, cache) => getClientEnrollmentsTool("c-1", start, end, client, cache),
};

async function windowSent(tool: DatedTool, start?: string, end?: string) {
  const client = new RecordingClient();
  await tool.call(start, end, client, new SimpleCache(5));
  const params = client.gets.find((get) => get.url === tool.url)?.params;
  return [params?.[tool.startParam], params?.[tool.endParam]];
}

const wholeDay = (tool: DatedTool, day: string) => (tool.sendsTimes ? [`${day}T00:00:00`, `${day}T23:59:59`] : [day, day]);

describe("B105, B143, B150: one explicit date covers that one day", () => {
  beforeEach(() => {
    setSystemTime(new Date("2026-12-26T03:00:00Z"));
  });
  afterEach(() => {
    setSystemTime();
  });

  for (const tool of TOOLS) {
    it(`${tool.name} with only startDate ends on that date`, async () => {
      expect(await windowSent(tool, "2028-03-01")).toEqual(wholeDay(tool, "2028-03-01"));
    });

    it(`${tool.name} with only endDate starts on that date`, async () => {
      expect(await windowSent(tool, undefined, "2026-10-31")).toEqual(wholeDay(tool, "2026-10-31"));
    });

    it(`${tool.name} with both dates sends them unchanged`, async () => {
      const [firstDay, lastDay] = [wholeDay(tool, "2026-10-31"), wholeDay(tool, "2028-03-01")];
      expect(await windowSent(tool, "2026-10-31", "2028-03-01")).toEqual([firstDay[0], lastDay[1]]);
    });

    it(`${tool.name} with neither date keeps its default window`, async () => {
      expect(await windowSent(tool)).toEqual(tool.defaultWindow);
    });
  }

  it.each([
    ["only startDate runs on to 365 days after today", "2026-10-31", undefined, ["2026-10-31", "2027-12-25"]],
    ["only endDate starts today", undefined, "2027-03-01", ["2026-12-25", "2027-03-01"]],
    ["both dates sends them unchanged", "2026-10-31", "2028-03-01", ["2026-10-31", "2028-03-01"]],
    ["neither date keeps its default window", undefined, undefined, ["2026-12-25", "2027-12-25"]],
  ])("getClientEnrollments is excluded from the one-day rule: %s", async (_case, start, end, expected) => {
    expect(await windowSent(CLIENT_ENROLLMENTS_KEEPS_ITS_OPEN_ENDED_WINDOW, start, end)).toEqual(expected);
  });
});
