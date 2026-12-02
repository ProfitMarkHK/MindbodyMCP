import { describe, expect, it } from "bun:test";
import { seatState, type SeatState } from "../src/tools/seatState.js";

describe("seatState", () => {
  // Every combination of the three flags; precedence waitlisted > late-cancelled > signed-in > booked.
  const table: Array<[waitlistId: number | null, signedIn: boolean, lateCancelled: boolean, expected: SeatState]> = [
    [null, false, false, "booked"],
    [null, true, false, "signed-in"],
    [null, false, true, "late-cancelled"],
    [null, true, true, "late-cancelled"],
    [61, false, false, "waitlisted"],
    [61, true, false, "waitlisted"],
    [61, false, true, "waitlisted"],
    [61, true, true, "waitlisted"],
  ];

  for (const [waitlistId, signedIn, lateCancelled, expected] of table) {
    it(`WaitlistId ${waitlistId}, SignedIn ${signedIn}, LateCancelled ${lateCancelled} -> ${expected}`, () => {
      const visit = { SignedIn: signedIn, LateCancelled: lateCancelled, WaitlistInfo: { WaitlistId: waitlistId, WaitlistOrderNumber: null } };
      expect(seatState(visit)).toBe(expected);
    });
  }

  it("treats a missing WaitlistInfo and missing flags as booked", () => {
    expect(seatState({})).toBe("booked");
    expect(seatState({ WaitlistInfo: null })).toBe("booked");
  });
});
