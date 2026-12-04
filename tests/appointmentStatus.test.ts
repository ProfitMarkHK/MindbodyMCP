import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import {
  APPOINTMENT_ACTIONS,
  APPOINTMENT_STATUSES,
  appointmentRefusal,
  type AppointmentAction,
} from "../src/tools/appointmentStatus.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));

const ALL_ACTIONS_WRITTEN_OUT_BY_HAND: AppointmentAction[] = [
  "details", "reschedule", "sessionType", "applyPayment", "confirm",
  "unconfirm", "arrive", "unarrive", "complete", "cancel",
];
const ISSUE_101_TARGET_TABLE: Record<string, AppointmentAction[]> = {
  Booked: ALL_ACTIONS_WRITTEN_OUT_BY_HAND,
  Confirmed: ALL_ACTIONS_WRITTEN_OUT_BY_HAND,
  Requested: ALL_ACTIONS_WRITTEN_OUT_BY_HAND,
  Arrived: ALL_ACTIONS_WRITTEN_OUT_BY_HAND.filter((a) => a !== "cancel"),
  Completed: ["details"],
  NoShow: ["details"],
  Cancelled: [],
  LateCancelled: [],
  None: [],
  "Not A Status": [],
};

describe("appointment status table (#101)", () => {
  it("lists exactly the actions the table was decided for", () => {
    expect([...APPOINTMENT_ACTIONS].sort()).toEqual([...ALL_ACTIONS_WRITTEN_OUT_BY_HAND].sort());
  });

  it("covers every status in the spec enum, plus one outside it", () => {
    expect(Object.keys(ISSUE_101_TARGET_TABLE).sort()).toEqual([...APPOINTMENT_STATUSES, "Not A Status"].sort());
  });

  for (const [status, allowed] of Object.entries(ISSUE_101_TARGET_TABLE)) {
    for (const action of APPOINTMENT_ACTIONS) {
      const allow = allowed.includes(action);
      it(`${status} × ${action}: ${allow ? "allowed" : "refused"}`, () => {
        const refusal = appointmentRefusal(status, action);
        if (allow) expect(refusal).toBeNull();
        else expect(refusal).toContain(status);
      });
    }
  }

  it("refuses a missing or non-string status for every action", () => {
    for (const raw of [undefined, null, 3, "booked"]) {
      for (const action of APPOINTMENT_ACTIONS) expect(appointmentRefusal(raw, action)).not.toBeNull();
    }
  });

  it("matches the Appointment.Status and Visit.AppointmentStatus enums in docs/openapi.json", () => {
    const defs = spec.definitions;
    expect([...APPOINTMENT_STATUSES]).toEqual(defs["Mindbody.PublicApi.Dto.Models.V6.Appointment"].properties.Status.enum);
    expect([...APPOINTMENT_STATUSES]).toEqual(defs["Mindbody.PublicApi.Dto.Models.V6.Visit"].properties.AppointmentStatus.enum);
  });
});
