# API Reference

## Tools

### getTeacherSchedule

Retrieves a teacher's class schedule for a specified date range.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `teacherName` | string | Yes | Full name of the teacher | - |
| `startDate` | string | No | Start date (YYYY-MM-DD) | Only when omitted: `endDate` if given, else today at the site |
| `endDate` | string | No | End date (YYYY-MM-DD) | Only when omitted: `startDate` if given, else 7 days after today at the site |

#### Response

```typescript
interface TeacherSchedule {
  teacher: {
    id: number;
    name: string;
    email?: string;
  };
  dateRange: {
    start: string;  // YYYY-MM-DD
    end: string;    // YYYY-MM-DD
  };
  totalClasses: number;
  classes: Array<{
    id: number;
    name: string;
    startTime: string;      // ISO 8601 datetime
    endTime: string;        // ISO 8601 datetime
    duration: number;       // minutes
    location: string;
    isSubstitute: boolean;
    isCanceled: boolean;
    spotsAvailable: number;
    totalSpots: number;
  }>;
  summary: {
    byDay: Record<string, number>;      // "Monday": 3
    byLocation: Record<string, number>;  // "Main Studio": 5
    byClassType: Record<string, number>; // "Yoga": 8
  };
}
```

#### Examples

```typescript
// Basic usage
await getTeacherSchedule("Alexia Bauer");

// With date range
await getTeacherSchedule("John Smith", "2024-03-15", "2024-03-22");

// Next week
const nextMonday = getNextMonday();
const nextSunday = addDays(nextMonday, 6);
await getTeacherSchedule("Sarah Johnson", nextMonday, nextSunday);
```

#### Error Handling

| Error | Description | Solution |
|-------|-------------|----------|
| Teacher not found | The specified teacher name doesn't match any staff member | Check spelling, try partial match |
| Invalid date range | End date is before start date | Ensure dates are in correct order |
| API rate limit | Too many requests to Mindbody API | Wait and retry, increase cache TTL |
| Authentication failed | Invalid or expired credentials | Check environment variables |

### getStaffAppointments

View appointments. Every parameter is optional. With neither date, it covers today through seven days out, using the site's calendar date (see [Dates and Timezones](#dates-and-timezones)).

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `staffIds` | number[] | No | Staff IDs to filter by | - |
| `locationIds` | number[] | No | Location IDs to filter by | - |
| `startDate` | string | No | Start date (YYYY-MM-DD) | Only when omitted: `endDate` if given, else today |
| `endDate` | string | No | End date (YYYY-MM-DD) | Only when omitted: `startDate` if given, else 7 days from today |
| `appointmentIds` | number[] | No | Specific appointment IDs | - |
| `clientId` | string | No | A single client ID (not a list) | - |

#### Response

```typescript
interface StaffAppointmentsResponse {
  appointments: Array<{
    id: number;
    status: string;
    staffId: number;
    staffName: string;
    sessionTypeId: number;
    sessionTypeName: string;
    locationId: number;
    locationName: string;
    startDateTime: string;   // site-local, no UTC offset
    endDateTime: string;
    clientId?: string;
    clientName?: string;
    clientEmail?: string;
    clientPhone?: string;
    notes?: string;
    staffRequested: boolean;
    providerId?: string;
    duration: number;        // minutes
    confirmed?: boolean;
    firstAppointment: boolean;
    resources?: Array<{ id: number; name: string }>;
  }>;
  totalAppointments: number;
}
```

#### Examples

```json
{ "clientId": "12345", "startDate": "2026-10-20", "endDate": "2026-10-27" }
```

#### Error Handling

| Error | Description | Solution |
|-------|-------------|----------|
| Mindbody error | Thrown by the API client and returned as an error result (`isError: true`) with Mindbody's message | Check the dates, IDs and credentials |

### addAppointment

Wraps `POST /appointment/addappointment` and returns `appointment` from the response's `Appointment`. If a 200 has no appointment details (`Appointment` is missing, `null`, or has no positive integer `Id`, as in `{}`), the booking may still be saved, so the tool returns `success: true` with no `appointment` and a message telling the caller to look the appointment up with `getStaffAppointments` before booking again. That reply has not been observed. A refused call returns `success: false` and the error text.

### updateAppointment

Updates an existing appointment: reschedule it (new `startDateTime`), change staff, session type or notes, or apply one status action with `execute`. It does not cancel. Use `cancelAppointments`.

Ownership, status and timing are verified before anything is written, and none of the guards can be skipped by omitting an argument. An appointment that fails a guard is reported in `rejected` and nothing is sent.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client ID who owns the appointment | - |
| `appointmentId` | number | Yes | Appointment ID | - |
| `startDateTime` | string | No | New start date/time (reschedule) | - |
| `endDateTime` | string | No | New end date/time | - |
| `staffId` | number | No | Change staff | - |
| `sessionTypeId` | number | No | Change the session type (service), sent as `SessionTypeId`. A positive integer. Allowed on `Booked`, `Confirmed`, `Requested` and `Arrived`; refused on every other status (see "Appointment status table"). Not a reschedule, so it may be combined with `applyPayment`. | - |
| `resourceIds` | number[] | No | Resource IDs | - |
| `notes` | string | No | Notes | - |
| `execute` | string | No | One of `confirm`, `unconfirm`, `arrive`, `unarrive`, `complete`. `cancel` and `latecancel` are refused client-side with no API call. `complete` additionally requires the appointment to have started. | - |
| `executePayment` | boolean | No | Deprecated and ignored: not part of the Mindbody API | - |
| `sendEmail` | boolean | No | Send email | - |
| `applyPayment` | boolean | No | Apply a current applicable client service from that client's account. Refused alongside a reschedule, and on a `Completed` or `NoShow` appointment. | - |
| `test` | boolean | No | Dry run, sent as `Test`. Every guard still runs. Mindbody validates the update and saves nothing; the result has `dryRun: true` and no `appointment`. See "Dry run". A non-boolean is refused before any request. | `false` (`Test` omitted) |

#### Guards

| Guard | Rule |
|-------|------|
| Request shape | `clientId` is a non-empty string, `appointmentId` a positive integer, `sessionTypeId`, when given, a positive integer, and `test`, when given, a boolean. No API call is made if any fails. |
| Ownership | The appointment must belong to `clientId`, looked up with `GET /appointment/staffappointments`. Someone else's appointment — or one outside the window, one year back through two years ahead — is reported as `not found for this client`, which never names the real owner. |
| Status | Every action the update includes must be allowed by the "Appointment status table" below. `Cancelled`, `LateCancelled`, `None` and unknown statuses accept no update; `Completed` and `NoShow` accept only notes, staff and resources (a completed appointment has been checked out, so changing its service would desync it from the sale). |
| Timing | `execute: complete` requires the appointment to have started, compared in the site's timezone. `complete` is the revenue write: it finalises attendance and, with a purchased service on the appointment, the money. `arrive` and `unarrive` are not time-gated, because arrival is recorded against a booked appointment, including one booked for a later day; ownership and status keep them safe. `confirm` and `unconfirm` move no attendance or money, so they are not gated either. |
| Timezone | If the site timezone cannot be resolved, nothing is looked up and nothing is written. |

#### Appointment status table

One table, `APPOINTMENT_ALLOWED_ACTIONS` in `src/tools/appointmentStatus.ts`, decides which writes an appointment accepts by its status (decided 2026-11-29, issue #101). `updateAppointment`, `cancelAppointments` and `cancelClientBooking` all use it. An update that changes several things is checked once per action it includes, and always as `details`, so a closed status refuses even an empty update.

| Status | details | reschedule | sessionType | applyPayment | confirm, unconfirm | arrive, unarrive | complete | cancel |
|---|---|---|---|---|---|---|---|---|
| `Booked`, `Confirmed`, `Requested` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `Arrived` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ |
| `Completed`, `NoShow` | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| `Cancelled`, `LateCancelled`, `None` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| any value outside the spec enum | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |

Why each row: an `Arrived` client is present (see "Arrived appointments"); `Completed` and `NoShow` are annotate only, so attendance and revenue cannot be replayed; nothing in this server reverses a cancellation; `None` is not a booking state, and nothing has decided what a write to it would mean. A status without a row is a compile error.

`details` is notes, `staffId` and `resourceIds`. The time checks (`complete` needs a started appointment, `cancel` a future one) are separate. The table applies only to statuses read from `GET /appointment/staffappointments` or `GET /client/clientschedule`, never to a POST response (D-14). On `-99` (2026-12-01), 409 appointment visits on `/client/clientschedule` carried the same `AppointmentStatus` as the appointment's `Status`, and none was `None`.

#### Response

```typescript
interface UpdateAppointmentResponse {
  success: boolean;
  appointment?: {
    id: number;
    status: string;
    startDateTime: string;
    endDateTime: string;
    staffName: string;
    sessionTypeId?: number; // as Mindbody returns it after the update
  };
  message: string;
  dryRun?: true; // only on a successful test call; appointment is then absent
}
```

If a 200 has no appointment details (`Appointment` is missing, `null`, or has no positive integer `Id`, as in `{}`), the update may still be applied, so the tool returns `success: true` with no `appointment` and a message telling the caller to look the appointment up with `getStaffAppointments` before repeating the update. That reply has not been observed. A refused call returns `success: false` and the error text.

#### Dry run

`test: true` sends the same request with `Test: true`. `UpdateAppointmentRequest` documents it as "validated, but no new appointment data is added". The guards are unchanged, so a dry run is refused wherever a real call would be. It is also refused with `sendEmail` or `applyPayment`. A refused dry run sends no POST. A successful dry run returns `success: true`, `dryRun: true`, no `appointment`, and a message that says nothing was saved. A Mindbody refusal is `success: false` with no `dryRun`.

The spec is not proof: `POST /client/addclient` on `-99` refuses `Test: true` outright. The live tier probes this endpoint (`updateAppointment test=true validates a notes change and leaves the appointment unchanged`): it sends a dry run that would change the notes, then re-reads the appointment and requires the original notes, times, staff and status. **Observed on `-99` on 2026-11-16:** Mindbody accepted the dry run and the re-read showed the original notes unchanged.

`addAppointment`, `cancelAppointments` and `addClientToClass` take the same `test` argument with the same result contract: every guard still runs, `Test: true` is sent only when `test === true`, and a successful dry run returns `success: true`, `dryRun: true`, no created id and a message saying nothing was saved. `addAppointment` and `updateAppointment` refuse `test: true` with `sendEmail` or `applyPayment`; `cancelAppointments` refuses it with `sendEmail` or `lateCancel`, because those would email a client or forfeit a service if the flag were ignored. A dry-run booking leaves the class cache untouched.

**Write flags must be booleans.** The MCP SDK does not check arguments against a tool's schema, so a `"true"` or `1` can arrive. Every write tool refuses a present but non-boolean `test`, `sendEmail`, `sendAccountEmails`, `lateCancel`, `applyPayment`, `requirePayment`, `waitlist`, `inStore`, `staffRequested` or `useAccountCredit` that it accepts, `null` included, before any request, naming the flag (`test "true" is not a boolean`). It never reads such a value as true or false. This covers `checkoutShoppingCart`, `purchaseContract`, `addClientToClass`, `removeClientFromClass`, `addClient`, `updateClient`, `addAppointment`, `updateAppointment`, `cancelAppointments`, `cancelClientBooking`, `addClientToEnrollment` and `cancelEnrollmentVisits`.

Observed on `-99`: `addClientToClass Test: true` was accepted on 2026-11-17 (60 future classes, no visits saved). On 2026-11-27 the live tier saw all three save nothing: no visit, no appointment (the same slot then booked for real), and a cancellation dry run left the appointment `Booked` (a real cancel then removed it from the same lookup). This does not show that Mindbody refuses an invalid request in test mode. See E-6/E-7 in `docs/mindbody-spec-discrepancies.md`.

#### Session type changes

The use case is a booking made under the wrong service (for example "Extensions – Application" when the client had "Extensions – Removal"), corrected before checkout so the sale uses the right pricing option. The appointment is usually already `Arrived`. Cancelling and rebooking is not an alternative: an `Arrived` appointment cannot be cancelled here (see "Arrived appointments"), and a rebooked appointment loses its history.

| Status | Session type change |
|---|---|
| `Booked`, `Confirmed`, `Requested`, `Arrived` | allowed |
| `Completed`, `NoShow` | refused: the appointment has been checked out or has taken place |
| `Cancelled`, `LateCancelled`, `None`, unknown | refused for every update |

Mindbody may reset the end time to the new session type's default duration, so the response's `startDateTime`, `endDateTime` and `sessionTypeId` are returned for the caller to check (on the -99 sandbox, 30-minute type 23 changed to 60-minute type 200 kept the old end time). Mindbody's errors are returned unchanged as `success: false`. A type the staff member does not offer fails with the generic `Something went wrong. Please try again. (Code: Unknown)`, so check `getBookableItems` filtered by `staffIds` first. An appointment with a payment applied refuses any type change (`Payment found. Session type can't be updated when payment already applied.`).

#### Examples

```json
{ "appointmentId": 987654, "startDateTime": "2026-10-23T15:00:00" }
```

```json
{ "appointmentId": 987654, "execute": "arrive" }
```

```json
{ "clientId": "100015", "appointmentId": 987654, "sessionTypeId": 88 }
```

```json
{ "clientId": "100015", "appointmentId": 987654, "notes": "Allergic to latex", "test": true }
```

#### Error Handling

| Error | Description | Solution |
|-------|-------------|----------|
| `execute` is `cancel` or `latecancel` | Refused with `success: false`; no API call is made | Use `cancelAppointments` |
| Unsupported `execute` value | Refused with `success: false`; the message lists the allowed values | Use one of the allowed values |
| Mindbody error | Returned as `success: false` with Mindbody's message | Check the appointment ID and its status |

### cancelAppointments

Cancels future appointments for one client. This is the only cancel path in the server.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client ID who owns every appointment | - |
| `appointmentIds` | number[] | Yes | 1 to 3 appointment IDs, no duplicates | - |
| `lateCancel` | boolean | No | Record as late cancellations. Honoured only inside the site's late-cancel window (see below) | false |
| `sendEmail` | boolean | No | Email the client about the cancellation | false |
| `test` | boolean | No | Dry run, sent as `Test` with `Execute: cancel`. Every guard still runs; nothing is saved and the result has `dryRun: true` with an empty `cancelled` list. Refused with `lateCancel` or `sendEmail`. | `false` (`Test` omitted) |

#### Guards

All guards run before any cancellation is sent. The request is all-or-nothing: if any appointment fails a guard, none are cancelled.

- Exactly one client per call.
- 1 to 3 appointment IDs (`MAX_CANCELLATIONS_PER_REQUEST`), no duplicates.
- Each appointment must belong to `clientId`. Ownership is checked with `GET /appointment/staffappointments` filtered by `ClientId`. An appointment that belongs to another client, or falls outside the lookup window (today through two years out), is reported as "not found for this client".
- Each appointment must start in the future, compared in the site's timezone. If the site timezone cannot be resolved, nothing is written (see the error table).
- Each appointment's status must allow `cancel` in the "Appointment status table": only `Booked`, `Confirmed` and `Requested` do. `Cancelled`, `LateCancelled`, `Completed`, `NoShow`, `Arrived`, `None` and any unknown status are refused (for `Arrived`, see below).

Once the guards pass, each cancellation is sent through `POST /appointment/updateappointment` with `Execute: cancel` (or `latecancel`), one at a time.

#### Arrived appointments

`Arrived` is non-cancellable through this tool, even when the start time is still in the future (a client can be marked arrived on an appointment booked for later). An arrived client is physically present, so cancelling, and especially late-cancelling, which forfeits the service, is a staff-side correction that belongs in the Mindbody front desk, not in an AI-driven tool. The tool fails closed and its error tells the caller to un-arrive the appointment or cancel it in Mindbody directly.

The `Cancelled` / `LateCancelled` status check is defence in depth. The sandbox never returns those rows from `GET /appointment/staffappointments` (D-4 in `docs/mindbody-spec-discrepancies.md`), so re-cancelling an already-cancelled appointment normally ends at `not found for this client` before the status check is reached.

#### Email is not dry-run

`sendEmail` defaults to `false`, but `sendEmail: true` makes Mindbody email the real client (only if the client has an email address and automatic emails have been set up), and the cancellation itself is committed. Nothing in the tool previews or undoes either. A dry run is the exception: `test: true` refuses `sendEmail: true` and `lateCancel: true` before any request, because the first would email a client and the second would forfeit a service if `Test` were ignored. A successful dry run validates every ID, saves nothing and returns `dryRun: true` with an empty `cancelled` list; a failure partway through reports "nothing was saved" rather than a partial cancellation.

#### Late-cancel window

A late cancel forfeits the service, so `lateCancel: true` is bounded. The Mindbody v6 spec does not expose the site's late-cancel window: no `Site`, `Location`, `SessionType` or `Program` field states it (`Program.CancelOffset` exists but is described only as "The offset to use for the service category", with no unit or meaning, so it is not used). The operator therefore states it in `MINDBODY_LATE_CANCEL_WINDOW_HOURS`:

- Set to a positive number of hours: `lateCancel: true` is honoured only for an appointment that starts within that many hours of now, compared in the site's timezone. Any appointment further out fails the all-or-nothing guard with `late cancel refused: it starts more than N hour(s) from now, outside the site's late-cancel window; cancel without lateCancel`.
- Non-numeric or not positive (`24h`, `0`): invalid, never read as unset. A `lateCancel: true` request is refused before any lookup or write, with `late cancel refused: MINDBODY_LATE_CANCEL_WINDOW_HOURS is invalid: "24h" is not a positive number of hours; ...`, even when rules are set. `cancelClientBooking` refuses an omitted `lateCancel` the same way.
- Unset or empty: a `lateCancel: true` request is refused before any lookup or write, with `late cancel refused: the site's late-cancel window is unknown. Set MINDBODY_LATE_CANCEL_WINDOW_HOURS ...` (id `-1`).
- `lateCancel: false` (the default) is unaffected.

##### Per-service windows (`MINDBODY_LATE_CANCEL_WINDOW_RULES`)

Mindbody sets the window per pricing option, so one number can be wrong both ways: too large records an on-time cancel as late, too small refuses a genuine late cancel. `MINDBODY_LATE_CANCEL_WINDOW_RULES` is an optional JSON array of rules, checked in order before `MINDBODY_LATE_CANCEL_WINDOW_HOURS`; the first match wins and the default is the fallback.

```bash
MINDBODY_LATE_CANCEL_WINDOW_HOURS=24
MINDBODY_LATE_CANCEL_WINDOW_RULES='[{"serviceId":10,"hours":2},{"programId":3,"hours":24},{"sessionTypeId":7,"hours":12}]'
```

- A rule is `{ serviceId?, programId?, sessionTypeId?, hours }`. It names at least one id, and every id it names must equal the booking's (AND). Ids are positive integers, `hours` a positive number. No other keys are accepted, so a typo such as `serviceID` is an error rather than a rule that never matches.
- `serviceId` is the pricing option's id: `Visit.ProductId` ("the ID of the pricing option"), the same as `ClientService.ProductId`. It is not `Visit.ServiceId`, which is the client's own purchase and differs per client.
- Where each id comes from:

  | Booking | `serviceId` | `programId` | `sessionTypeId` |
  |---|---|---|---|
  | Enrollment session (`cancelEnrollmentVisits`) | the visit's `ProductId` | class `ClassDescription.Program.Id` | class `ClassDescription.SessionType.Id` |
  | Drop-in class (`removeClientFromClass`) | the client's booked visit for that class, read from `GET /client/clientschedule` for that day (always read, for the seat check) | class `ClassDescription.Program.Id` | class `ClassDescription.SessionType.Id` |
  | Appointment (`cancelAppointments`) | never known: the spec's `Appointment` has only `ClientServiceId` (the client's pass) | `ProgramId` | `SessionTypeId` |

- **Fail closed.** If a rule names an id that the booking's lookup did not reveal (for example a `serviceId` rule ahead of an appointment), the tool cannot tell whether the rule applies, so it refuses rather than trying the next rule: `late cancel refused: cannot tell whether MINDBODY_LATE_CANCEL_WINDOW_RULES[i] (...) applies, because the booking's serviceId is not known; pass lateCancel: false to cancel normally`. Put `programId`/`sessionTypeId` rules for appointments before any `serviceId` rule. A rule whose known id differs is skipped even if its other ids are unknown.
- No rule matches and `MINDBODY_LATE_CANCEL_WINDOW_HOURS` is unset: refused, naming both variables. With rules set but no default, that is decided per booking, after the lookup and before any write.
- Invalid JSON, a non-array, a non-object entry, a missing or non-positive `hours`, a non-integer id, an unknown key, or a rule with no id: every `lateCancel: true` is refused before any lookup or write, with `late cancel refused: MINDBODY_LATE_CANCEL_WINDOW_RULES is invalid: rule <i> <entry> ...` naming the entry.
- A rule's refusal names it: `late cancel refused: it starts more than 2 hour(s) from now, outside the late-cancel window of MINDBODY_LATE_CANCEL_WINDOW_RULES[0] (serviceId 10); ...`. The default window keeps its original text.
- Unset or empty: no rules, and behaviour, reads and messages are exactly the single-window behaviour above.
- `lateCancel: false` never reads either variable.

Code: `lateCancelConfig`, `resolveLateCancelWindow` and `lateCancelRefusalFor` in `src/utils/lateCancel.ts`.

`cancelEnrollmentVisits` applies the same bound to enrollment sessions, and so does `removeClientFromClass` (drop-in classes). With `lateCancel: true` the latter, before any write: refuses if the window is unset or invalid (no lookup, no write); resolves the site timezone (refuses if it cannot); looks the class up with `GET /class/classes` filtered by `ClassIds`, from now through two years ahead in the site's zone; and refuses if the class is not found (including one that has already started) or is returned more than once. It then reads the client's schedule for that day and refuses unless the client holds exactly one booked seat in the class, by the same seat check as a normal cancel. Last, it refuses if the class starts more than the window from now. It returns `{ success: false, message }` with the same refusal texts as above.

`lateCancel: false` (the default) is guarded too (issue #102). Before the POST it resolves the site timezone, makes the same `GET /class/classes` lookup, then reads `GET /client/clientschedule` for the class's day (waitlist entries included), and refuses with `cancel refused: ...` and no POST when:
- the timezone, the class lookup or the schedule lookup fails;
- the class is not found as an upcoming class, is returned more than once, or has already started (site zone);
- the client holds no visit for the class (`not found for this client`; a row naming another client counts as none) or more than one;
- the visit's seat state (`seatState`, `src/tools/seatState.ts`) is not `booked`: a waitlist entry (with a pointer to remove it from the waitlist instead), a signed-in visit, or an already late-cancelled one.

For a booked, future seat the POST body is unchanged: `{ ClientId, ClassId, LateCancel: false, SendEmail }`. A normal cancel therefore costs two GETs plus the cached site lookup.

`removeClientFromClass` also takes `sendEmail` (default `false`), sent as `SendEmail` on `POST /class/removeclientfromclass`. As above, it is not a dry run: `true` can email a real client. A cancel that any guard refuses makes no POST, so no email is sent.

#### Response

```typescript
interface CancelAppointmentsResponse {
  success: boolean;
  dryRun?: true; // only on a successful test call; cancelled is then empty
  cancelled: Array<{ id: number; status: string; startDateTime: string }>;
  rejected: Array<{ id: number; reason: string }>; // id -1 means the whole request was rejected
  message: string;
}
```

#### Examples

```json
{ "clientId": "12345", "appointmentIds": [987654, 987655], "lateCancel": false, "sendEmail": true }
```

#### Error Handling

| Error (`rejected[].reason`) | Description | Solution |
|-----------------------------|-------------|----------|
| `not found for this client` | Missing, owned by another client, or outside the lookup window. Nothing is cancelled. | Check the ID and client ID |
| `appointment has already started or is in the past` | Start time is not in the future. Nothing is cancelled. | Nothing to cancel |
| `appointment status is <Status>, which cannot be cancelled` | Cancelled, LateCancelled, Completed, NoShow, Arrived or None. Nothing is cancelled. For `Arrived` the message adds how to proceed. | Completed means checked out; it cannot be cancelled here. For Arrived, un-arrive it (`updateAppointment` with `execute: "unarrive"`) or cancel it in Mindbody directly |
| `appointment status "<value>" is not a known Mindbody appointment status` | The status read is outside the spec's enum. Nothing is written. | Check the appointment in Mindbody |
| `duplicate appointment id in request` | The same ID appears twice | Remove the duplicate |
| `late cancel refused: it starts more than N hour(s) from now, ...` | `lateCancel: true` on an appointment outside `MINDBODY_LATE_CANCEL_WINDOW_HOURS`. Nothing is cancelled. | Cancel without `lateCancel` |
| `late cancel refused: the site's late-cancel window is unknown. ...` (id `-1`) | `lateCancel: true` with `MINDBODY_LATE_CANCEL_WINDOW_HOURS` unset and no rules. Nothing is looked up or cancelled. | Set the variable, or cancel without `lateCancel` |
| `late cancel refused: MINDBODY_LATE_CANCEL_WINDOW_RULES is invalid: ...` (id `-1`) | `lateCancel: true` with malformed rules; the message names the entry. Nothing is looked up or cancelled. | Fix the rule |
| `late cancel refused: cannot tell whether MINDBODY_LATE_CANCEL_WINDOW_RULES[i] ... applies` | A rule ahead of the match names an id the appointment does not carry (always `serviceId`). Nothing is cancelled. | Order appointment rules first, or pass `lateCancel: false` |
| `late cancel refused: the booking ... matches no rule ...` | Rules set, no rule matches, no default. Nothing is cancelled. | Add a rule or `MINDBODY_LATE_CANCEL_WINDOW_HOURS` |
| `at most 3 appointments may be cancelled per request` | More than 3 IDs. Nothing is cancelled. | Split into several calls |
| `appointment lookup failed` | Verification lookup failed. Nothing is cancelled. | Retry |
| `site timezone unavailable: <reason>` (id `-1`) | The site's timezone could not be resolved, so start times cannot be compared. Nothing is cancelled. | Check the site record's `TimeZone`; set `MINDBODY_SITE_TIMEZONE` only if the record has none, and unset it if it disagrees with the record |
| Mindbody write error | Cancellations already made stand and appear in `cancelled`; the call stops at the failing ID. | Re-check the listed appointments with `getStaffAppointments` |

### cancelClientBooking

Cancels one booking for one client and chooses late or normal. It resolves and decides; the write is delegated to the guarded tool for the booking's kind, so ownership, status, timezone and all-or-nothing guards are the same code as when those tools are called directly. No new endpoint is used.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client who owns the booking | - |
| `classId` | number | One locator | Class ID of a drop-in or enrollment session | - |
| `appointmentId` | number | One locator | Appointment ID | - |
| `visitId` | number | One locator | Visit ID from `getClientSchedule` | - |
| `startDateTime` | string | One locator | Site-local `YYYY-MM-DDTHH:MM[:SS]`, no offset | - |
| `classScheduleId` | number | No | Narrows a `startDateTime` match; only with `startDateTime` | - |
| `lateCancel` | boolean | No | Omitted: decided from the window. `true`: refused outside it. `false`: normal | omitted |
| `sendEmail` | boolean | No | Email the client. Passed to whichever tool does the write | false |
| `observeBalance` | boolean | No | Read the paying service's `Remaining` and the account balance before and after the write, and return `impact` | false |

#### Steps

1. Validate: exactly one locator, positive integer ids, `startDateTime` format. `lateCancel: true` with neither `MINDBODY_LATE_CANCEL_WINDOW_HOURS` nor rules set is refused here with the shared `late cancel refused: the site's late-cancel window is unknown ...` text, before any read. An invalid `MINDBODY_LATE_CANCEL_WINDOW_HOURS` or `MINDBODY_LATE_CANCEL_WINDOW_RULES` refuses `lateCancel: true` **and omitted** here too, naming the value or entry; only `false` proceeds.
2. Resolve the site timezone (refuse if it cannot) and read `getClientScheduleTool`: the locator's day for `startDateTime`, otherwise today through 30 days.
3. Match the locator. Drop rows whose seat `state` is waitlisted, late-cancelled or signed in, appointments whose status refuses `cancel` in the "Appointment status table" (anything but `Booked`, `Confirmed` or `Requested`, so before any balance or appointment read), or already started. One row left proceeds; zero or several refuse with `candidates`.
4. Resolve the booking's window: the default when no rules are set (no extra read), otherwise the first matching rule (see *Per-service windows*). An appointment's `ProgramId`/`SessionTypeId` are read with one `GET /appointment/staffappointments`, only when rules are set. Decide the mode (table below), then call the delegate with a client wrapper that records the POST body and result. The wrapper passes every call through unchanged.
5. If the POST failed, re-read the schedule once over the same window and report the outcome.

| Kind | Delegate | POST |
|------|----------|------|
| `appointment` | `cancelAppointments` | `/appointment/updateappointment` `{ AppointmentId, Execute: cancel\|latecancel, SendEmail }` |
| `enrollment` | `cancelEnrollmentVisits` | `/class/removeclientfromclass` `{ ClientId, ClassId, VisitId, LateCancel, SendEmail, Test: false }` |
| `class` | `removeClientFromClass` | `/class/removeclientfromclass` `{ ClientId, ClassId, LateCancel, SendEmail }` |
| `waitlist` | refused | none |

| `lateCancel` | Window applies, start inside | Window applies, start outside | No window applies (default unset, no rule matches) | A rule cannot be decided |
|---|---|---|---|---|
| omitted | late | normal | normal | refused, no POST |
| `true` | late | refused, no POST | refused (before any read when nothing is configured) | refused, no POST |
| `false` | normal | normal | normal | normal |

`decision.windowHours` and `decision.windowSource` say which window applied: `MINDBODY_LATE_CANCEL_WINDOW_HOURS` or `MINDBODY_LATE_CANCEL_WINDOW_RULES[i] (...)`.

#### Outcomes

| `outcome` | `success` | When |
|---|---|---|
| `cancelled` | true | The delegate's POST succeeded, or it failed and the re-read no longer shows the booking as booked |
| `still-booked` | false | The POST failed and the re-read still shows the booking |
| `unknown` | false | The POST failed and the re-read failed too; check Mindbody before retrying |
| `refused` | false | Nothing was sent: a request, resolution, decision or delegate guard refused it |

The POST is never retried after a 5xx or a lost response (`src/api/client.ts` replays a POST only after a 401, when nothing was applied). A failed `removeclientfromclass` or `updateappointment` may still have landed, which is why the re-read decides.

#### Response

```typescript
interface CancelClientBookingResult {
  success: boolean;
  outcome: 'cancelled' | 'still-booked' | 'unknown' | 'refused';
  mode?: 'late' | 'normal';           // undefined only when refused before resolution
  booking?: ClientBooking;            // the resolved getClientSchedule row
  candidates?: ClientBooking[];       // on a refused resolution
  decision?: { mode; requested?: boolean; windowHours?: number; windowSource?: string; hoursUntilStart: number; reason: string };
  receipt?: {
    tool: 'cancelAppointments' | 'cancelEnrollmentVisits' | 'removeClientFromClass';
    endpoint?: string;                // undefined when the delegate refused before writing
    request?: Record<string, unknown>; // the exact POST body
    response?: unknown;               // Mindbody's body on success
    error?: string;                   // the POST's error on failure
    sentAt?: string;                  // ISO instant
    toolResult: unknown;              // the delegate's own return value
  };
  reconcile?: { readAt: string; booking: ClientBooking | null; error?: string }; // after a failed POST
  impact?: CancelImpact;              // only with observeBalance: true
  message: string;
}
```

The receipt is the record; nothing is persisted.

#### Observed forfeit (`observeBalance`)

The API cannot report a late-cancel fee: `docs/openapi.json` has no fee field, and `AccountBalance` is one aggregate with no ledger. What it can show is whether a pre-paid session was consumed. With `observeBalance: true` (code: `src/tools/cancelImpact.ts`):

1. Resolve the paying client service: the visit's `ServiceId` for a class or enrollment session; for an appointment, its `ClientServiceId` from one `GET /appointment/staffappointments`.
2. Before the write: one `GET /client/clientcompleteinfo` with `RequiredClientData: [Services, Memberships]`. It gives that service's `Remaining` (looked up by id in `ClientServices` and `ClientMemberships`) and `Client.AccountBalance`. A membership can be listed in both; rows with the same name and `Remaining` count as one, and two different rows for the id leave `observed: false` rather than guess.
3. After the write, only when a POST was sent and the before read worked: the same GET again.

So it adds two GETs for a class or enrollment session and three for an appointment. Omitted or `false`, it adds none. The reads never change the write or `outcome`: a failed read after a successful cancel leaves `success: true` and sets `impact.observed: false` with the error.

```typescript
interface CancelImpact {
  observed: boolean;             // true only when Remaining was read before and after
  reason?: string;               // why not: no ServiceId / ClientServiceId, service not found, no Remaining, read error
  serviceId?: number;            // the client service (purchased pricing option)
  serviceName?: string;
  remainingBefore?: number;
  remainingAfter?: number;
  consumed?: number;             // remainingBefore - remainingAfter; negative means a session was returned
  accountBalanceBefore?: number; // Client.AccountBalance, not attributed to this cancel
  accountBalanceAfter?: number;
  accountBalanceDelta?: number;  // after - before
  readAtBefore: string;          // ISO instants
  readAtAfter?: string;          // undefined when no after read was made
  caveats: string[];             // always: no fee ledger, out-of-window fees, unlimited plans, booking-time draws
}
```

Every number is a value read from the API or the difference of two. The service is never guessed: a visit with no `ServiceId`, or a service that is not on the account or matches two different rows, gives `observed: false`. An unlimited plan has no `Remaining`, so it gives `observed: false` too. The account balance is still read in those cases. `estimatedValue` from the issue is not reported yet: it needs the purchase record, which is the purchase-history ticket's work.

`consumed` is what the counts show, not what the policy says. If a site draws the session when the class is booked, a normal cancel returns it (`consumed: -1`) and a late cancel keeps it (`consumed: 0`). A fee posted after `readAtAfter` does not show, so a zero `accountBalanceDelta` does not mean no charge.

#### Example

```json
{ "clientId": "12345", "classId": 2201 }
```

```json
{
  "success": true, "outcome": "cancelled", "mode": "late",
  "decision": { "mode": "late", "windowHours": 24, "hoursUntilStart": 3, "reason": "starts in 3h, inside the 24h late-cancel window" },
  "receipt": { "tool": "removeClientFromClass", "endpoint": "/class/removeclientfromclass",
               "request": { "ClientId": "12345", "ClassId": 2201, "LateCancel": true } }
}
```

### checkoutShoppingCart

Processes a shopping cart checkout. A cart item can carry `appointmentIds` to reconcile existing booked appointments.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client ID | - |
| `items` | array | Yes | Cart items: `{ item: { type, metadata }, quantity, appointmentIds?, discountAmount?, appointmentBookingRequests? }`. `item.type` is `Service`, `Product`, `Package` or `Tip`. See "Cart items" below. | - |
| `payments` | array | Yes | Payment methods: `{ type, metadata: { amount, ... } }`. `type` is `Cash`, `Check`, `CreditCard`, `Comp`, `Custom` or `StoredCard`. | - |
| `inStore` | boolean | No | In-store purchase | false |
| `promotionCode` | string | No | Promotion code | - |
| `sendEmail` | boolean | No | Send email receipt | true |
| `locationId` | number | No | Location ID | - |
| `test` | boolean | No | Dry run, sent as `Test: true`: Mindbody validates the cart and computes its totals but records no sale. See "Dry run" below. Omitted or false, `Test` is not sent. | false |

#### Cart items

The tool builds each cart item's `Item.Metadata` itself; it does not pass the caller's `metadata` through. The accepted keys are:

| `item.type` | `item.metadata` | Sent as |
|---|---|---|
| `Service` | `{ id }`: the pricing option ID | `Item: { Type: 'Service', Metadata: { Id } }` |
| `Product` | `{ id }`: the product ID | `Item: { Type: 'Product', Metadata: { Id } }` |
| `Package` | `{ id }`: the package ID | `Item: { Type: 'Package', Metadata: { Id } }` |
| `Tip` | `{ amount }` | `Item: { Type: 'Tip', Metadata: { Amount } }` |

Any other key (`price`, `name`, a second `id` on a tip, ...) is dropped without error. `docs/openapi.json` types `CheckoutItem.Metadata` as a bare `object` and points to Mindbody's "Cart Item Metadata" page for its contents, so the table above is this tool's contract, not a schema the spec publishes.

Per-item fields beside `item` and `quantity`, all optional. Each maps to a property of `CheckoutItemWrapper` in the spec:

- `appointmentIds` → `AppointmentIds`: existing appointments this item reconciles. See "Guards".
- `discountAmount` → `DiscountAmount`: amount taken off the item. It must be a non-negative number, or the checkout is refused before any request. Omitted, no `DiscountAmount` key is sent. The spec says it "is ignored for packages". The discount shows only in the cart's `discountTotal` and `grandTotal`: on `-99` (2026-11-16) a 5 discount on a 30 service gave `DiscountTotal` 5 and `GrandTotal` 25, but the line's `DiscountAmount` came back 0. So a result line's `discountAmount` is passed through as reported, and its `total` is `price × quantity` before discount.
- `appointmentBookingRequests` → `AppointmentBookingRequests`: new appointments to book and pay for with this item. The spec says it "applies only to pricing option items" (`Service`). Each entry is `{ staffId, locationId, sessionTypeId, startDateTime, notes? }`, sent as `StaffId`, `LocationId`, `SessionTypeId`, `StartDateTime` (site-local `yyyy-mm-ddThh:mm:ss`) and `Notes`. Mindbody ignores `Notes`: the spec's `CheckoutAppointmentBookingRequest` has no such property, and on `-99` (2026-11-16) an appointment booked with notes came back with `Notes: null`, in the checkout response and on a read-back. Set notes afterwards with `updateAppointment`. Its `EndDateTime`, `Resources` and `ProviderId` are not exposed. Unlike `appointmentIds`, these entries pass no ownership guard: they create appointments rather than pay for existing ones.

The spec's other wrapper fields (`SalesNotes`, `ClassIds`, `VisitIds`, `EnrollmentIds`, `CourseIds`, `Id`) are not exposed.

#### No per-sale price override

Every item sells at its catalogue price. The REST API has no field that sets a different price for one sale, and `DiscountAmount` only lowers one. A sale that needs another price, including any 0-priced option billed by the hour, must be recorded in the Mindbody web app. A client purchases read (`GET /client/clientpurchases`, the `getClientPurchases` tool where this server has it) can then confirm it.

The evidence, from `Test: true` probes on the `-99` sandbox on 2026-10-28 (issue #32). The sandbox currently refuses user tokens, so none of this could be re-run for this write-up:

- `CheckoutItemWrapper` in `docs/openapi.json` has no price field. Its properties are `Item`, `Quantity`, `DiscountAmount`, `SalesNotes`, `AppointmentIds`, `AppointmentBookingRequests`, `ClassIds`, `VisitIds`, `EnrollmentIds`, `CourseIds` and `Id`.
- 68 checkouts placed 22 candidate keys at three levels: inside `Item.Metadata`, on `Item`, and on the cart item. The keys were `Price`, `price`, `UnitPrice`, `SalePrice`, `CustomPrice`, `OverridePrice`, `PriceOverride`, `ItemPrice`, `NewItemPrice`, `NewPrice`, `ManualPrice`, `OnlinePrice`, `PricePaid`, `Total`, `TotalAmount`, `Subtotal`, `SubTotal`, `Cost`, `Rate`, `Value`, `Amount` and `amount`. Every one was ignored without an error.
- A committed (`Test: false`) checkout carrying several of those keys, with a payment matching the intended price, was refused: `The input payment total (107) does not match the calculated total (100)`.
- A negative `DiscountAmount` on a 0-priced service left the total at 0.
- The web app's override is a form field (`newItemPrice`) posted to the classic ASP Point of Sale page, not to the REST API. A sale at an overridden price reads back through `GET /client/clientpurchases` and `GET /sale/sales` as `PurchasedItems[].UnitPrice`, with no override flag. So the API can read an overridden price but cannot write one.

Changing the catalogue price around a sale (`PUT /sale/services`) was rejected: it changes the price for every concurrent sale, and it changes the pricing option rather than overriding one checkout.

#### Guards

Every guard below runs on a dry run exactly as on a real checkout, and refuses before any request.

A `test`, `sendEmail` or `inStore` that is present but not a boolean refuses the checkout, so `test: "true"` never commits a sale.

A `discountAmount` that is negative or not a finite number refuses the checkout.

Every `appointmentIds` entry (across all items) is verified before the sale is sent, all-or-nothing: if any one fails, nothing is charged and no partial cart is built. The check is the same ownership lookup `cancelAppointments` and `updateAppointment` use (`GET /appointment/staffappointments` filtered by `ClientId`, a year back through two years ahead). An appointment that belongs to another client, or is outside that window, is reported as `not found for this client`; the owner is never named. If the site timezone or the lookup fails, the checkout is refused (fail closed). A request with no `appointmentIds` makes no lookup.

#### Dry run (`test: true`)

Mindbody's test mode does **not** check payments. On the `-99` sandbox (2026-10-28) a Cash payment of 107 against a cart total of 100 passed with `Test: true`, while the same cart with `Test: false` was refused (`The input payment total (107) does not match the calculated total (100) for the entire cart.`). So the tool checks payments itself: it sums `payments[].metadata.amount` and compares it with the returned `GrandTotal` in whole cents. On a mismatch it returns `success: false` with both figures, as the real call would.

A dry-run result carries `dryRun: true`. The response's `ShoppingCart.SaleId` is never returned: in test mode the sandbox still hands one back, but no such sale exists (`GET /sale/sales` by that id returns no rows). `shoppingCart.id` is the cart id, not a sale id.

#### Response

The response has `success`, a `shoppingCart` with totals (`subTotal`, `discountTotal`, `taxTotal`, `grandTotal`) and `items`, and a top-level `appointments` list. Each cart item carries `appointments`: the IDs of the appointments that item reconciled. A dry run adds `dryRun: true`.

A cart item's `name`, `price` and `taxRate` come from its nested `Item`. The spec's `CompletedSale.ItemBase` lists no properties, so these follow the shape seen on the sandbox (C-22). `CartItem` has no per-line tax, and the spec gives `Item.TaxRate` no scale, so `taxRate` is passed through raw and no line tax is computed; `taxTotal` is the cart's tax.

#### Examples

```json
{
  "clientId": "12345",
  "items": [
    { "item": { "type": "Service", "metadata": { "id": 111 } }, "quantity": 1, "appointmentIds": [987654] }
  ],
  "payments": [{ "type": "CreditCard", "metadata": { "amount": 75 } }]
}
```

#### Error Handling

| Error | Description | Solution |
|-------|-------------|----------|
| `Appointment(s) failed verification (<id>: not found for this client; ...); nothing was charged.` | An `appointmentIds` entry is not this client's. Nothing is charged. | Check the appointment ID and `clientId` |
| `test "true" is not a boolean; nothing was charged.` | A non-boolean `test`, `sendEmail` or `inStore`. Nothing is sent. | Pass `true` or `false`, or omit it |
| `discountAmount must be a non-negative number (got ...); nothing was charged.` | A negative or non-numeric `discountAmount`. Nothing is sent. | Pass a number of 0 or more; a higher price must be sold in the web app |
| `Appointment id(s) ... are not positive integers; nothing was charged.` | A malformed ID. Nothing is charged. | Fix the ID |
| `Could not verify the appointments (site timezone unavailable: ... / appointment lookup failed: ...); nothing was charged.` | The ownership lookup could not run. Nothing is charged. | Retry; check the site record's `TimeZone` |
| `Dry run: the payment total (<sum>) does not match the calculated total (<GrandTotal>); ...` | `test: true` and the payments do not sum to the cart total. The real checkout would be refused. | Fix the payment amounts |
| `Dry run: Mindbody returned no GrandTotal, ...` | `test: true` and the response had no cart total, so payments could not be checked | Retry; check the items |
| Mindbody error | Returned as `success: false` with Mindbody's message | Check item IDs, payment amounts and the appointment IDs |

### getActiveSessionTimes

Returns the active session start times: the business-hours increments at which a session of each type can start. This is not bookable availability; use `getBookableItems` for that. A booking's start must also be one of these times, or Mindbody refuses it with `InvalidBookingTime`.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `scheduleType` | string | No | `All`, `Class`, `Enrollment` or `Appointment` | `All` |
| `sessionTypeIds` | number[] | No | Session types to report | - |
| `startTime` | string | No | Time-of-day window start | - |
| `endTime` | string | No | Time-of-day window end | - |

#### Response

```typescript
interface GetActiveSessionTimesResponse {
  activeTimes: string[];                                  // "HH:MM:SS" start times
  bySessionType: Array<{ sessionTypeId: number; activeTimes: string[] }>;
  totalActiveTimes: number;                               // activeTimes.length
}
```

The API returns the per-session-type breakdown in `SessionTypeActiveSessionTimes`. That field was absent from the older `docs/openapi.json` and **is present in the current one** (the refreshed spec pinned at SHA-256 `970ffa101a254868290056081b062ee128c74b04d880190aa1605bfbb0068941`).

#### Examples

```json
{ "scheduleType": "Appointment", "sessionTypeIds": [111] }
```

### getBookableItems

Searches for windows in which a session could be booked. Read the name carefully: **"bookable items" is only the name of the endpoint and the tool — no response field is called `BookableItems`.** The response list key is `Availabilities`.

```
GET /appointment/bookableitems   →  { PaginationResponse, Availabilities: Availability[] }
```

`docs/openapi.json` agrees: `GetBookableItemsResponse` has exactly `PaginationResponse` and `Availabilities`, whose items are `#/definitions/Mindbody.PublicApi.Dto.Models.V6.Availability`.

#### The trap

Reading `BookableItems` off the response returns `undefined`, which reads back as an empty list — so a correct answer from the API is indistinguishable from "nothing is bookable". One probe hit exactly this: the response carried `PaginationResponse | Availabilities` with `TotalResults: 125`, while `response.BookableItems ?? []` yielded `0`. Always read `Availabilities`.

#### `Availabilities` appears in two endpoints with two different jobs

The same key name, and the same `Availability` item type, is returned in two places. The placement differs:

| Where | Path | Shape | Use case |
|-------|------|-------|----------|
| Top level | `GET /appointment/bookableitems` | `response.Availabilities[]` | **Booking discovery.** "Is there room for this session type, for whom, and roughly when?" Input to `addAppointment`. |
| Nested per staff | `GET /appointment/scheduleitems` | `response.StaffMembers[].Availabilities[]` | **Schedule display.** Rendering one staff member's working day (alongside their `Appointments[]` and `Unavailabilities[]`). Not a booking pre-check. |

`GET /appointment/scheduleitems` has no top-level `Availabilities` at all: `GetScheduleItemsResponse` is `{ PaginationResponse, StaffMembers }`, so a `scheduleitems` row is only reachable through its staff member.

#### An availability row is a window, not a slot

Live shape from `-99`, session type 23, on 2026-10-20:

```
row keys   : Id, Staff, SessionType, Programs, StartDateTime, EndDateTime,
             BookableEndDateTime, Location, PrepTime, FinishTime, IsMasked,
             ShowPublic, ResourceAvailabilities
StartDateTime      = 2026-10-20T05:00:00
EndDateTime        = 2026-10-20T10:00:00
BookableEndDateTime= 2026-10-20T09:55:00
```

Observed row spans run from 120 to 750 minutes. So a row says "staff 100000061 is available for session type 23 at location 1 between 05:00 and 10:00" — it does **not** assert that `05:00:00` is bookable. Three separate filters apply after this read:

1. **Active session times.** A start must also fall on one of the session type's active times, or the booking fails with `InvalidBookingTime`. Get them from `getActiveSessionTimes`.
2. **Staff must actually be able to sell it.** A window can belong to staff who cannot take that booking, refused at `addAppointment` with a validation error availability alone cannot predict. Observed on `-99`: `ValidationFailed — The staff member does not have availability configured for the requested service.` (`tests/live/README.md` records the sibling refusal `The staff member is not an instructor for the requested service`.)
3. **The session must fit.** `BookableEndDateTime` is the last permitted start, per the spec's own description.

Treat `bookableitems` as narrowing the search space, never as a pre-flight that guarantees `addAppointment` will succeed.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `sessionTypeIds` | number[] | **Yes in practice** | Session types to find availability for. The spec marks it optional; `-99` answers `SessionTypeIds is a required parameter.` (`MissingRequiredFields`) without it. On `-99`, 66 of 95 session types are `Type: "Appointment"`; the live tier filters to those, since the other types (e.g. `Type: "Enrollment"`) are not what an appointment booking needs. | - |
| `locationIds` | number[] | No | Locations. Leave it out when discovering: filtering can narrow to nothing (`locationIds=98` → `0` rows for session type 23, while the same unfiltered query reports `TotalResults: 125`). | all |
| `staffIds` | number[] | No | Restrict to specific staff | all |
| `startDate` | string | No | Window start (`YYYY-MM-DD`) | Only when omitted: `endDate` if given, else today |
| `endDate` | string | No | Window end (`YYYY-MM-DD`) | Only when omitted: `startDate` if given, else 7 days from today |
| `limit`, `offset` | number | No | Pagination — see `PaginationResponse` (`TotalResults` counts beyond the returned page) | 100 |

#### Use case summary

- **"Where can I book this client in?"** → `getBookableItems` (`Availabilities`), then intersect with `getActiveSessionTimes`, then attempt `addAppointment`.
- **"What does this staff member's day look like?"** → `getScheduleItems` and read `StaffMembers[].Availabilities`.
- **"At what times of day can this type of session start at all?"** → `getActiveSessionTimes`. That answer is neither an availability nor a bookable item; it is a repeating list of times-of-day with no date attached.

### getClients

`clientIds` goes to `GET /client/clients` in batches of 20 (`MAX_CLIENT_IDS_PER_REQUEST` in `src/utils/clientBatch.ts`), one batch after another so a long list does not burst the rate limit. Each batch is read through `fetchAllPages`; rows are merged and de-duplicated by `Id`, the first row seen wins, and `totalClients` is the merged count. A failed batch fails the whole call. With no `clientIds` it is one paged read.

The cap is Mindbody's: the spec's `request.clientIDs` notes "maximum 20 clients at once", and production enforces it, answering a larger request with `ClientIds should not be more than 20` (`InvalidParameter`, observed 2026-11-11). `tests/clientManagement.test.ts` ("getClientsTool with more than 20 clientIds") pins the batching.

### addClientArrival

Wraps `POST /client/addarrival` with `ClientId` and `LocationId`. The spec's `AddArrivalResponse` has only `ArrivalAdded` and `ClientService`, no `Message`, so on success the tool returns `arrivalAdded` from the response and the fixed message "Client checked in successfully". A 200 with `ArrivalAdded: false` returns `success: false`, `arrivalAdded: false` and "Mindbody added no arrival. The client was not checked in."; that reply has not been observed for a real call. A 200 whose `ArrivalAdded` is missing or not a boolean (`null`, or a string such as `"false"`) returns `success: false` with no `arrivalAdded` and a message saying the outcome is unknown and to check in Mindbody before retrying; that reply has not been observed either. A 5xx, a timeout, a request that got no response (including a refused connection), a 2xx whose body was cut off or is not valid JSON, and a 3xx also return `success: false` with no `arrivalAdded`: the message says the outcome is unknown and to check in Mindbody before retrying, followed by the error detail. The client marks these with `UnknownWriteOutcomeError` (`src/api/unknownWriteOutcomeError.ts`). A refused call (a 4xx), or an error before the request is sent, such as read-only mode, a failed sign-in or a request axios rejects without opening a connection (an unsupported protocol, an invalid option), returns `success: false`, `arrivalAdded: false` and the error text.

### updateClient

Updates an existing client. The server nests the changed fields under `Client`, sets `Id` to the client, and sends `CrossRegionalUpdate: false`. Mindbody refuses the fields at the top level with `Client (Code: MissingRequiredFields)`, and it refuses `CrossRegionalUpdate: true` at a site outside a region ("The current site does not belong to a region").

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client to update | - |
| `updates` | object | Yes | Any of `firstName`, `lastName`, `email`, `mobilePhone`, `birthDate`, `addressLine1`, `city`, `state`, `postalCode`, `emergencyContactName`, `emergencyContactPhone`, `sendAccountEmails`. Only the fields given are sent. An empty string is a given field: it is sent as `""`, not dropped. Whether Mindbody then clears the field, ignores it or refuses it is unverified, so read the client back after blanking one. | - |

#### Request body

`POST /client/updateclient` is sent as:

```json
{
  "Client": { "Id": "12345", "FirstName": "Sarah", "Email": "sarah@example.com" },
  "CrossRegionalUpdate": false
}
```

### getClientSchedule

A client's bookings in a window, one flat row per booking, shaped so a cancel flow can resolve "Jane's 6pm tonight" to the ids the cancel tools take. Read-only: no POST.

Reads `GET /client/clientschedule` with `ClientId`, `StartDate`, `EndDate` and `IncludeWaitlistEntries: true`, through `fetchAllPages`. The read is shared with `getClientEnrollments` and `cancelEnrollmentVisits` (`fetchClientSchedule` in `src/tools/enrollmentManagement.ts`). When some rows have a `ClassId`, it also reads `GET /class/classes` by `ClassIds` (chunks of 50, same helper as `getClientEnrollments`) to learn each class's program. An empty schedule costs one request. Staff and location names come from the cached `/staff/staff` and `/site/locations` catalogues, each read only when a row carries that id.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client to look up | - |
| `startDate` | string | No | Start date (YYYY-MM-DD), sent unchanged | Only when omitted: `endDate` if given, else today at the site |
| `endDate` | string | No | End date (YYYY-MM-DD), sent unchanged | Only when omitted: `startDate` if given, else 30 days after today at the site |

#### `kind`

Checked in this order; the first match wins.

| `kind` | Rule | Cancel with |
|--------|------|-------------|
| `waitlist` | `WaitlistInfo.WaitlistId` is set | Not a seat. Remove it from the waitlist |
| `appointment` | `AppointmentId > 0` | `cancelAppointments` (`appointmentId`) |
| `enrollment` | `ClassId > 0` and the class's `ClassDescription.Program.ScheduleType` is `Enrollment` | `cancelEnrollmentVisits` (`visitId`) |
| `class` | Any other `ClassId > 0`, including a class `/class/classes` did not return | `removeClientFromClass` (`classId`) |

#### Response

```typescript
interface GetClientScheduleResponse {
  bookings: Array<{
    kind: 'waitlist' | 'appointment' | 'enrollment' | 'class';
    visitId: number;
    classId?: number;            // undefined on appointments (Mindbody sends 0)
    appointmentId?: number;      // undefined on class rows (Mindbody sends 0)
    appointmentStatus?: string;  // appointment rows only
    startDateTime: string;       // site-local, no offset
    endDateTime: string;
    name?: string;
    staffId?: number;
    staffName?: string;          // undefined when the staff catalogue lacks the id
    locationId?: number;
    locationName?: string;       // undefined when the location catalogue lacks the id
    serviceId?: number;          // Visit.ServiceId: the client's purchase that pays
    serviceName?: string;
    productId?: number;          // Visit.ProductId: the pricing option; what a late-cancel rule's serviceId matches
    programId?: number;          // from the class; undefined on appointments
    programName?: string;
    sessionTypeId?: number;      // class ClassDescription.SessionType.Id; undefined on appointments
    state?: 'waitlisted' | 'late-cancelled' | 'signed-in' | 'booked'; // seatState, in that precedence; undefined on appointments
    signedIn: boolean;
    lateCancelled: boolean;
    missed: boolean;             // the sandbox sets it on future unattended enrollment visits too
    isWaitlisted: boolean;
    waitlistEntryId?: number;
  }>;                            // sorted by startDateTime
  totalBookings: number;
}
```

The tool does not decide whether a cancellation would be late. That policy belongs to the cancel path.

### getClientEnrollments

A client's enrollments (courses, workshops, series) with every session they hold, grouped by enrollment.

Two reads, both paginated: `GET /client/clientschedule` (`IncludeWaitlistEntries: true`) for the client's visits, then `GET /class/classes` with `ClassIds` (chunks of 50) to resolve each visit's class. A visit is an enrollment session when its class's `ClassDescription.Program.ScheduleType` is `Enrollment`. Drop-in class visits and appointment visits (no `ClassId`) are excluded. The visit record itself has no enrollment marker; on the sandbox `VisitType` and `TypeGroup` are identical for enrollment and drop-in visits, which is why the class is resolved.

Earlier versions read `/client/clientenrollments`, which is not in `docs/openapi.json` and returns HTTP 404.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client to look up | - |
| `startDate` | string | No | Start date (YYYY-MM-DD) | Today at the site |
| `endDate` | string | No | End date (YYYY-MM-DD) | 365 days after today at the site |

Past sessions appear only when `startDate` is given.

#### Response

```typescript
interface GetClientEnrollmentsResponse {
  enrollments: Array<{
    classScheduleId: number;   // the enrollment; addClientToEnrollment's classScheduleId
    name: string;
    programId?: number;
    programName?: string;
    staffId?: number;
    staffName: string;
    locationId?: number;
    locationName: string;
    semesterId?: number;
    sessions: Array<{
      visitId: number;         // what cancelEnrollmentVisits takes
      classId: number;
      startDateTime: string;   // site-local, no UTC offset
      endDateTime: string;
      signedIn: boolean;
      lateCancelled: boolean;
      missed: boolean;         // Mindbody's flag; set on future unattended sessions too, so not "absent"
      makeUp: boolean;
      isWaitlisted: boolean;   // the visit carries a waitlist entry
      waitlistEntryId?: number;
    }>;
    totals: { sessions: number; attended: number; missed: number; lateCancelled: number; waitlisted: number };
  }>;
  totalEnrollments: number;
  totalSessions: number;
}
```

#### Examples

```json
{ "clientId": "12345", "startDate": "2026-10-01", "endDate": "2026-12-31" }
```

### cancelEnrollmentVisits

Cancel 1 to 3 future enrollment sessions for one client, by visit ID, via `POST /class/removeclientfromclass` with `ClientId`, `ClassId`, `VisitId`, `LateCancel`, `SendEmail`. The endpoint accepts enrollment visits (sandbox, `Test: true`). Mindbody has no operation that moves a client between enrollment dates: cancel here, then call `addClientToEnrollment` again.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Owner of every visit | - |
| `visitIds` | number[] | Yes | 1 to 3 visit IDs from getClientEnrollments, no duplicates | - |
| `lateCancel` | boolean | No | Record as late cancellations. Bounded by `MINDBODY_LATE_CANCEL_WINDOW_HOURS` exactly as in `cancelAppointments` | `false` |
| `sendEmail` | boolean | No | Email the client | `false` |

#### Guards

Every guard runs before anything is written, and one failure rejects the whole request:

1. Request shape: one client, 1 to 3 positive integer IDs, no duplicates.
2. The site timezone resolves (fail closed otherwise).
3. The visit is on the client's own schedule (`GET /client/clientschedule`, today through two years out). Another client's visit reads as "not found for this client".
4. The visit is a booked enrollment session: it has a `ClassId`, is not a waitlist entry, and its class (`GET /class/classes`) belongs to an `Enrollment` program. A drop-in class visit is refused with a pointer to `removeClientFromClass`.
5. The session starts in the future in the site's zone.
6. The visit is not already late-cancelled or signed in. Mindbody's `Missed` flag is not a guard: the sandbox sets it on every future, not-yet-attended enrollment visit.
7. With `lateCancel: true`, the session starts within `MINDBODY_LATE_CANCEL_WINDOW_HOURS` of now; with that variable unset or invalid the request is refused before any lookup (see *Late-cancel window* under `cancelAppointments`).

Writes are sequential. If one fails, the cancellations already made stand and are reported in `cancelled`; the failing ID is in `rejected`.

#### Response

```typescript
interface CancelEnrollmentVisitsResponse {
  success: boolean;
  cancelled: Array<{ visitId: number; classId: number; classScheduleId: number; startDateTime: string }>;
  rejected: Array<{ visitId: number; reason: string }>;
  message: string;
}
```

#### Examples

```json
{ "clientId": "12345", "visitIds": [100002, 100003] }
```

### getClientPurchases

Returns a client's purchase history with prices. It wraps `GET /client/clientpurchases` and reads every page through `fetchAllPages` on the `Purchases` key. Read-only: it makes no POST.

Use it to:
- value what a client bought (`ClientService` from `getClientCompleteInfo` has no price field);
- check whether a client already has a sale on a day before recording one with `checkoutShoppingCart` (pass the same date as `startDate` and `endDate`);
- read a sale back afterwards by `saleId`. A sale made in the Mindbody web app at an overridden price reads back as plain `price` and `purchasedItems[].unitPrice` (sandbox sale 100170630: a 10 Class Card at 77 instead of 100 reads `price: 77`, `totalAmount: 83.16`). There is no override flag.

The endpoint's own defaults are `StartDate: now` and `EndDate: end of today`, so a request that omits them returns almost nothing. The tool always sends both.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client to read | - |
| `startDate` | string or null | No | Site-local date (YYYY-MM-DD). Sent as `StartDate` `T00:00:00`; a timestamp keeps its own time. Its date part must be a valid calendar date, not after the day of `endDate`, or the call is refused before any request. On one day, two offset-free `YYYY-MM-DDTHH:MM:SS` timestamps (fraction optional) must also be in time order; any other pair on one day is sent unchanged. Without `endDate` it must be in the years 1900 to 2100, and a `T24` time on today or a later day is refused. The time part is not validated and an offset is not interpreted. `null` counts as omitted; an empty string is refused | 365 days before `endDate`; without `endDate`, 365 days before today, site zone |
| `endDate` | string or null | No | Site-local date (YYYY-MM-DD). Sent as `EndDate` `T23:59:59`; a timestamp keeps its own time, so one at noon stops at noon. Its date part must be a valid calendar date, or the call is refused before any request; without `startDate`, that date part is used to count back, and both it and the start it gives must be in the years 1900 to 2100. The time part is not validated and an offset is not interpreted. `null` counts as omitted; an empty string is refused | Today, site zone, or the day of `startDate` when that is later. When `startDate` is a timestamp on that last day, `EndDate` is the following midnight, because the spec describes the end as exclusive |
| `saleId` | number | No | Sent as `SaleId`: only the record for that sale | - |

#### Response

```json
{
  "purchases": [
    {
      "description": "10 Class Card", "price": 77, "amountPaid": 83.16, "discount": 0, "tax": 6.16,
      "returned": false, "quantity": 1, "accountPayment": false,
      "sale": {
        "id": 100170630, "saleDateTime": "2026-10-28T10:15:00", "locationId": 1,
        "purchasedItems": [
          { "id": 1192, "isService": true, "description": "10 Class Card", "unitPrice": 77, "quantity": 1,
            "totalAmount": 83.16, "returned": false, "contractId": 0,
            "expDate": "2027-10-28T00:00:00", "activeDate": "2026-10-28T00:00:00" }
        ],
        "payments": [{ "id": 77001, "amount": 83.16, "method": 1, "type": "Cash", "transactionId": 555 }]
      }
    }
  ],
  "totalPurchases": 1
}
```

- Every key exists on `ClientPurchaseRecord`, `Sale`, `PurchasedItem` or `SalePayment` in `docs/openapi.json`. Nothing is computed, and no per-session value is derived.
- A record with `AccountPayment: true` is a payment onto the client's account. It is kept and reported as `accountPayment: true`.
- `sale.saleDateTime` is site-local. Mindbody sends the site's date joined to a UTC time of day with a `Z`; the tool keeps the date and converts the time to the site zone, and fails if the zone cannot be resolved (D-11). Do not convert it again: the value is already in the site's zone and compares directly with appointment times.
- `UniqueClientId` is not exposed: `clientId` reads the same records.


Returns a client's whole wallet in one request: the client record (with `AccountBalance`), purchased services, contracts, memberships and arrival programs. It wraps `GET /client/clientcompleteinfo`, which returns all four collections in one object with no pagination (sandbox-verified: `Limit`/`Offset` are ignored silently and no `PaginationResponse` envelope exists), so the tool makes a single request and does not page it. Use it to read a client's balance before and after an action: one call instead of four.

By default the endpoint returns only services **expiring on or after today** — an undocumented behaviour that silently drops expired purchase history (verified on the sandbox: 7 of 88 services for the probe client; see [F-3](mindbody-spec-discrepancies.md#f-3-clientcompleteinfo-parameter-behaviour-probed-end-to-end)). Pass a wide past `startDate` to include expired purchases.

#### Parameters

| Parameter | Type | Required | Description | Default |
|-----------|------|----------|-------------|---------|
| `clientId` | string | Yes | Client to read | - |
| `requiredClientData` | string[] | No | Collections to return: any of `Services`, `Contracts`, `Memberships`, `ArrivalPrograms`. Omit for all four. These are the only values the API accepts; anything else is silently ignored with HTTP 200, so the tool rejects other values with an error instead | All four collections |
| `showActiveOnly` | boolean | No | `true` narrows `services` to the rows that can pay now (`current: true`). Other collections are unaffected | `false` |
| `startDate` | string | No | ISO date. Includes services **expiring on or after** this date (the observed semantics — the spec claims purchase date). Send e.g. `2000-01-01` to include expired purchase history | Today, which drops expired purchases |

#### Response

```json
{
  "client": { "id": "12345", "firstName": "Sarah", "lastName": "Johnson", "accountBalance": -42.5 },
  "services": [
    { "id": 7001, "productId": 55, "name": "10 Class Pack", "count": 10, "remaining": 6, "current": true,
      "activeDate": "2026-02-01T00:00:00", "expirationDate": "2026-08-01T00:00:00", "paymentDate": "2026-02-01T00:00:00",
      "programName": "Yoga", "programId": 3, "siteId": -99,
      "activationType": "OnFirstVisit", "cannotPayForClassesBeforeActivation": false }
  ],
  "contracts": [
    { "id": 9001, "contractId": 12, "name": "Unlimited Monthly", "soldDate": "2026-02-01T00:00:00",
      "startDate": "2026-02-01T00:00:00", "autopayStatus": "Active", "autoRenewing": true,
      "isMonthToMonth": true, "siteId": -99 }
  ],
  "memberships": [
    { "id": 3001, "name": "Unlimited Month", "remainingClasses": 8, "activeDate": "2026-02-01",
      "expirationDate": "2026-03-01", "programName": "Yoga", "programId": 3, "siteId": -99, "iconCode": "4" }
  ],
  "arrivals": [
    { "arrivalProgramId": 21, "arrivalProgramName": "Front Desk", "canAccess": true,
      "locations": [{ "id": 1, "name": "Main Studio" }] }
  ]
}
```

- `client` is omitted when the response carries no `Client`.
- `accountBalance` is omitted when the response carries no value. It is never coerced to `0`.
- `services[].remaining` maps `ClientService.Remaining`. `ClientService` has **no price field**, so the tool reports none.
- `contracts` and `memberships` use the same row shape as `getClientContracts` and `getClientMemberships`.
- `arrivals[].locations[].name` is resolved from the cached location catalogue. It is omitted when the catalogue does not hold the id.

#### What the tool does not send

Every omission below is backed by a sandbox probe (2026-10-26/27, evidence in
[F-3](mindbody-spec-discrepancies.md#f-3-clientcompleteinfo-parameter-behaviour-probed-end-to-end)):

- **`endDate` is not sent and not exposed.** It has no observable effect: `StartDate=2000-01-01&EndDate=2026-10-12` still returned every row purchased and expiring after that date. A parameter that verifiably does nothing is not exposed as if it did.
- **`useActivateDate` is not sent.** No probe could distinguish it from `false` (every probed row had `ActiveDate == PaymentDate`), so it is undetermined rather than verified, and undetermined parameters stay unsent.
- **`crossRegionalLookup`, `clientAssociatedSitesOffset`, `excludeInactiveSites` are not sent.** On a single-site client they produce no observable change, and an out-of-range offset answers HTTP 400 with a range message. Multi-site behaviour cannot be probed without creating cross-site data, so none of the three is exposed.
- **`uniqueClientId` is not exposed.** It verifiably works as an alternative lookup key (`uniqueClientId=100009444` returned the full wallet of the client whose `Id` is `008221`, and when both are sent `ClientId` wins), but it adds no capability: it reads the same data the tool already returns by `clientId`. Recorded in F-3 and raised with Mindbody, because the spec wrongly marks `clientId` as required and documents `uniqueClientId` with a description copied from the class endpoint.
- **`limit`/`offset` are not sent.** The endpoint ignores both silently and pages nothing.

## Planned Tools

### getClassSchedule (Coming Soon)

Get all classes for a date range, optionally filtered by location or class type.

```typescript
interface GetClassScheduleParams {
  startDate?: string;
  endDate?: string;
  locationIds?: number[];
  classTypeIds?: number[];
  limit?: number;
}
```

### createSubstitution (Coming Soon)

Create a substitute teacher assignment for a class.

```typescript
interface CreateSubstitutionParams {
  classId: number;
  originalTeacherId: number;
  substituteTeacherId: number;
  date: string;
  reason?: string;
}
```

### updateEvent (Coming Soon)

Update class or event details.

```typescript
interface UpdateEventParams {
  eventId: number;
  updates: {
    description?: string;
    capacity?: number;
    location?: number;
    startTime?: string;
  };
}
```

## Deliberate deviations from the spec

[`docs/openapi.json`](openapi.json) is the specification this server is written
against. **Where the specification and the live API disagree, an observation of
the live API decides, whether it was made on the sandbox or on a production
site.** Every entry below is deliberate. Anything not listed here is expected to
match the specification exactly, and `tests/spec-validating-client.ts` fails
code that sends an undocumented parameter. A row that names no environment was
observed on the sandbox.

Evidence for each row — the request, the HTTP status and the response — is in
[`docs/mindbody-spec-discrepancies.md`](mindbody-spec-discrepancies.md), which
names the section quoted in the last column.

| Endpoint | The spec says | The sandbox does | What the code does | Evidence |
|---|---|---|---|---|
| `GET /appointment/activesessiontimes` | `GetActiveSessionTimesResponse` documents `PaginationResponse`, `ActiveSessionTimes: string[]` and `SessionTypeActiveSessionTimes`, described as "omitted when `SessionTypeIds` is not supplied". | `SessionTypeActiveSessionTimes: [{SessionTypeId, ActiveSessionTimes}]` is present when `SessionTypeIds` is sent and absent otherwise, exactly as described. `ActiveSessionTimes` are `HH:MM:SS` strings, not objects. | Handles both shapes and merges the per-session-type grid across pages rather than reading page one. | D-1 |
| `GET /site/resources` | The 200 body is typed `{"type": "object"}`. No `Resource` model is referenced, so there is no documented list key. | Returns `{PaginationResponse, Resources: [{Id, Name}]}`. The documented `locationIds` and `resourceIds` filters return the full list. An unrecognised `SessionTypeIds` returns **HTTP 500** instead of being ignored. | Sends only documented parameters, reads the undocumented `Resources` key. | D-2 |
| `GET /appointment/staffappointments` | `Appointment.Status` documents `Cancelled` and `LateCancelled`; no status filter or exclusion is documented. | Never returns either status. A just-cancelled appointment disappears from the list instead of coming back as `Cancelled`. | Reads back a cancellation as *absent*. `cancelAppointments` verifies ownership, time and status against this list, so an absent row is the expected result. | D-4 |
| `POST /client/addclient` | `AddClientRequest` requires only `FirstName` and `LastName`. Its date-of-birth field is `BirthDate`; there is no `Birthday`. Required fields are not described as site-configurable. | Answers `The following are required: Birthday (Code: MissingRequiredFields)` when no date of birth is sent. | Sends `BirthDate` **and** `Birthday`, plus the undocumented aliases `Street` and `MobileNumber`. `addClient` therefore always creates a real client — see the next row. | D-5 |
| `POST /client/updateclient` | `CrossRegionalUpdate` is documented as propagating to every site in the region, falling back to a single-site update for a region that is not enabled. No default is stated. | Defaults to true and answers HTTP 400 `The current site does not belong to a region. If you are attempting to update a client at a single site, set CrossRegionalUpdate to false.` | Always sends `CrossRegionalUpdate: false`. | D-6 |
| `POST /sale/checkoutshoppingcart` | `CartItem.Appointments` is described as "the IDs of the appointments that were reconciled by this cart item" but typed as `Appointment[]`. The sibling `AppointmentIds` has the placeholder description "Gets or sets the item." | A committed sale that sent `AppointmentIds: [<id>]` did reconcile the appointment (it read back `Completed`), yet `CartItems[].Appointments`, `CartItems[].AppointmentIds` and the top-level `Appointments` all came back empty. | Accepts both shapes of `Appointments`, and states that an absent reconciliation list does not mean the sale failed. **To confirm which appointment a sale paid for, re-read the appointment.** | D-8 |
| `POST /client/addclient` and `POST /sale/purchasecontract` | Both request definitions document `Test: boolean` — "input information is validated, but not committed". | `addclient` with `Test: true` answers HTTP 400 `Test mode is not allowed for this endpoint.` `purchasecontract` with `Test: true` and no card demands a payment instrument the sandbox cannot supply. | Sends no `Test` flag to either. **`addClient` and `purchaseContract` always commit.** The endpoint behind `purchaseContract` does accept `Test: true` when paired with `UseAccountCredit: true` (D-10), but the tool does not expose it. | D-10 |
| `GET /sale/sales` and `GET /client/clientpurchases` | `SaleDateTime` is a `date-time`; Mindbody date-times are documented as site-local with no offset. | Returns the site-local sale date joined to a **UTC** time of day, with a `Z`. It is not an instant. Both parts were seen on the sandbox and on production. | Keeps the date and converts the time of day to the site zone. Fails if the zone cannot be resolved. | D-11 |
| `GET /sale/sales` | `PaginationResponse.TotalResults` is "Total number of results in dataset"; `Offset`/`Limit` index `Sales`. | Reports the sum of `Payments.length` (sale-payment pairs) while `Offset` counts sales; the empty page past the end reports `0`. Seen on the sandbox and on production. | Reads with `ignoreTotalResults`, so paging ends on a short page and `totalSales` counts sales returned. | D-12 |
| `GET /sale/sales` | `request.saleId` "Filters results to the requested sale ID"; no default date window is documented. | Sent alone, it searches only a recent window: a sale from weeks earlier returns `{Sales: [], TotalResults: 0}` at HTTP 200, while the same id with the day's `StartSaleDateTime`/`EndSaleDateTime` returns it. Seen on production. | `getSale` always sends `SaleId` with the given site-local day's full bounds, keeps only the row with that id, and throws a not-found error (never an empty sale). | D-15 |
| `GET /sale/services` | Only the array filter `request.sessionTypeIds` is documented; there is no singular form. | `SessionTypeId=23` returns the unfiltered 21 services; `SessionTypeIds=23` returns 1. Unknown query names are dropped without error, as they are across the API. | Sends the documented plural only. Worth knowing when a filter appears to do nothing: a mis-pluralised filter degrades to a full-table read with a 200, not an error. | D-7 |
| `GET /client/clientcompleteinfo` | `GetClientCompleteInfoResponse` types all four collections as arrays. | With `RequiredClientData` set, the unrequested collections come back as **JSON `null`**, not `[]`. Unknown `RequiredClientData` values are silently ignored with HTTP 200 and every collection is returned. | Maps every collection with `?? []` (load-bearing) and exposes `requiredClientData` validated to the four verified values, so a typo fails loudly instead of silently widening the response. | F-3 |
| `GET /client/clientcompleteinfo` | `StartDate` "Filters results to pricing options that are purchased on or after this date. Default: today's date." | Filters by **expiration** date; omitted, the window is expiry ≥ today and it silently drops expired purchase history. `EndDate` has no observable effect. | Sends no date by default — the observed default window is the snapshot the tool wants — and documents the observed semantics on `startDate` so a wide past value can recover history. | F-3 |
| `POST /appointment/updateappointment` with `Execute: cancel` or `latecancel` | The response `Appointment.Status` and `StartDateTime` describe the cancelled appointment. | On a successful `cancel`, `-99` echoes `Status: "NoShow"` and a year-1 `StartDateTime`; `latecancel` echoes the correct `LateCancelled` but the same year-1 `StartDateTime` and `EndDateTime`. The appointment is genuinely gone from later reads (D-4). | `cancelAppointments` reports the outcome it requested (`Cancelled` or `LateCancelled`) and the start time from the row its guards verified; it ignores those two echoed fields. `cancelClientBooking` inherits the corrected result in `receipt.toolResult`. | D-14 |

### Rules for a deviation

A deviation is added only when all of these hold. Adding one is not a judgement
call.

1. **The specification and the observed API genuinely disagree.** If the
   specification is silent, follow it and add nothing.
2. **There is captured evidence**: the request, the HTTP status and the
   response, recorded in
   [`docs/mindbody-spec-discrepancies.md`](mindbody-spec-discrepancies.md), naming
   the environment it came from.
3. **An observation of the live API is the only authority**, on the sandbox or
   on production. The documentation site, a forum post and a previous version
   of this code are not.
4. **The accommodation is load-bearing**: the call fails or silently does the
   wrong thing without it.
5. **Every record changes together**: the row in the table above, the evidence
   section, and a test whose name starts with the row's evidence id (`D-5: …`).
   `tests/deviation-records.test.ts` fails when a row has no such test, or a
   test names an id the table does not list.

If the sandbox and production disagree with each other, the entry records both
and says which one the code follows and why.

**Production probes** are read-only, and the operator approves each run before
it happens. This repository is public, so production evidence is recorded
without client data, record identifiers, sales figures or the business's name.

**Writes that cannot be probed** without creating a real record are aligned to
the specification. They are not deviations and get no row here, because the
table records what the API was seen to do. One remains:
`POST /class/substituteclassteacher` has no `Test` flag, so its request and
response shapes come from `docs/openapi.json` alone and have never been run
against the sandbox (E-1 in the discrepancies doc).

**The observed API does not get to invent response fields.** A field that
exists in neither the specification nor the observed response is not mapped. If
it can be recovered from an endpoint the server already reads and caches
(`/site/locations`, `/staff/staff`, `/site/sessiontypes`) it is resolved from
there; otherwise it is dropped and the tool's documentation says so. A field
that renders as `''` or `"Unknown"` without saying why is a defect.

**Some accommodations look like mistakes.** Sending `BirthDate` and `Birthday`
together (D-5) invites a well-meaning cleanup. Its row here and its `D-5:`
test are what protect it.

**When a deviation goes.** If Mindbody publishes a schema that matches the
observed behaviour, delete the row, the test and the code
accommodation together. D-5 is a site setting, not an API rule: if a production site does not
require `Birthday`, scope the accommodation to the site instead of sending it
unconditionally. The evidence is a dated audit; if the sandbox changes, re-run
the probes against `docs/openapi.json` before trusting a row.

## Type Definitions

### Core Types

```typescript
// Staff member information
interface Staff {
  Id: number;
  FirstName: string;
  LastName: string;
  Name: string;
  Email?: string;
  MobilePhone?: string;
  ImageUrl?: string;
  Bio?: string;
  isMale?: boolean;
}

// Location information
interface Location {
  Id: number;
  Name: string;
  Description?: string;
  Address?: string;
  Address2?: string;
  City?: string;
  State?: string;
  PostalCode?: string;
}

// Class description
interface ClassDescription {
  Id: number;
  Name: string;
  Description?: string;
  ImageUrl?: string;
}

// Individual class instance
interface Class {
  Id: number;
  ClassScheduleId: number;
  Location: Location;
  ClassDescription: ClassDescription;
  Staff: Staff;
  StartDateTime: string;
  EndDateTime: string;
  IsCanceled: boolean;
  IsWaitlistAvailable: boolean;
  IsAvailable: boolean;
  IsSubstitute: boolean;
  MaxCapacity: number;
  TotalBooked: number;
  WebCapacity: number;
  TotalBookedWaitlist: number;
}
```

### API Response Types

```typescript
// Pagination information
interface PaginationResponse {
  PaginationResponse: {
    RequestedLimit: number;
    RequestedOffset: number;
    PageSize: number;
    TotalResults: number;
  };
}

// Get classes response
interface GetClassesResponse extends PaginationResponse {
  Classes: Class[];
}

// Get staff response
interface GetStaffResponse extends PaginationResponse {
  StaffMembers: Staff[];
}
```

**Page size.** The live API does not cap `Limit` at 200. On the `-99` sandbox, `Limit=500` returned `RequestedLimit: 500`, `PageSize: 141` and `TotalResults: 141`: every row on one page. `fetchAllPages` asks for 200 rows per page by default and honours a larger page size from its caller.

## Dates and Timezones

Mindbody takes and returns every date and time as the site's local time with no UTC offset (for example `2026-10-18T08:00:00`). Send dates and times the same way.

- **Site zone.** The server reads the site's IANA timezone from `GET /site/sites` (`TimeZone`), cached for 60 minutes under the same key `getSites` uses.
- **Multi-site keys.** The lookup sends `SiteIds` for the chosen site (explicit `siteId` argument, else `MINDBODY_SITE_ID`) and must resolve to exactly one site. If the key reaches several sites and none was chosen, or the chosen one is not reachable, `getSites` returns `{ error, availableSites }` with no `site`, and the timezone cannot be resolved (so `cancelAppointments` refuses to write). The first site returned is never used by default.
- **Override.** `MINDBODY_SITE_TIMEZONE` (an IANA name, e.g. `America/Los_Angeles`) is used only when the site record is reachable but gives no usable `TimeZone`. A valid `TimeZone` from the API takes precedence, with two refusal cases on write paths (`cancelAppointments`, `cancelEnrollmentVisits`):
  - The site lookup failed (including the multi-site refusal above): the override is never consulted, and the write is refused.
  - The record has a usable `TimeZone` and the override names a different zone: the write is refused (`... disagrees with the site record's TimeZone ...`). Read tools ignore the override and use the record's zone.
- **No site configured.** If `MINDBODY_SITE_ID` is unset or blank, no `SiteId` header is sent (never the string `undefined`) and Mindbody applies the key's default; a multi-site key is then refused as above.
- **Default date ranges** are the site's calendar date, not the host machine's. For example, `getStaffAppointments` defaults to the site's today through seven days out.
- **One date only.** A read tool given only one of `startDate` and `endDate` covers that one day; its default window applies only when neither is given. There are two exceptions. In `getClientEnrollments` the missing side keeps its own default. In `getClientPurchases` a lone `startDate` runs through today, or through its own day when that is later, and a lone `endDate` starts 365 days before it.
- **Cancellation guard.** `cancelAppointments` compares each start time with now in the site zone. If the zone cannot be resolved, it refuses to write. The same comparison bounds `lateCancel` by `MINDBODY_LATE_CANCEL_WINDOW_HOURS`.
- **Read tools.** If the zone cannot be resolved, read tools with a default date range fall back to UTC and print one warning to stderr per process.
- **DST.** An ambiguous wall time (fall back; e.g. 01:30 in Los Angeles on the night the clocks go back) resolves to the earlier instant. A nonexistent wall time (spring forward; e.g. 02:30) moves forward by the gap, to 03:30.

## Rate Limiting

The Mindbody API has the following rate limits:

- **2000 requests per hour** per site
- **Page size**: the server asks for 200 rows per request and reads every page (see item 4). A live check recorded in [quality-gates.md](quality-gates.md) (Gate 13) found the API also accepts a larger `Limit` (500).

The MCP server implements several strategies to work within these limits:

1. **Response Caching**: 5-minute default cache for class data
2. **Teacher ID Caching**: 60-minute cache for staff lookups
3. **Automatic Retry (GET only)**: A GET is retried up to 3 times (1s, 2s, 4s) on a network error or a 5xx. Any request is replayed once after its first 401 with a fresh token, so a GET is sent at most 5 times and resets the token at most once (`nextStep` in `src/api/retryPolicy.ts`). A POST is replayed only after that 401, never after a 5xx or a lost response: see [Write requests are not retried](#write-requests-are-not-retried)
4. **Pagination**: Every paginated GET is read to completion through `fetchAllPages`, which throws rather than returning a truncated list (`MAX_PAGES` = 100 pages). `getStaffAppointments` and `getSales` request up to 4 pages at a time after the first, with at most 8 such requests in flight across the server; `getSales` can send up to 4 requests past the last page, because Mindbody overstates its `TotalResults`. Gate 13 enforces this (see [quality-gates.md](quality-gates.md))

### Write requests are not retried

A POST (`checkoutshoppingcart`, `updateappointment`, `addclienttoclass`, ...) that fails with a 5xx or loses its response has an unknown outcome: the server may have applied it before failing. Replaying it could charge a client twice or repeat an emailed cancellation. `docs/openapi.json` defines no idempotency key or header (nothing named `Idempotency*` appears in it), so the client cannot make a replay safe, and `MindbodyApiClient.request` does not retry a POST on a network error or a 5xx. The error carries the original message plus:

```
... The POST /sale/checkoutshoppingcart was NOT retried: the server may already have applied it, and Mindbody's public API v6 documents no idempotency key that would make a replay safe. Reconcile before retrying: read the record back (appointments, visits, sales, client) and repeat the write only if it did not land.
```

A 2xx whose body is cut off before it can be read is treated the same way, and so is a 3xx: redirects are followed for a GET but never for a POST, because following one would send the write again or replace its answer with the target's. A 4xx on a POST is a definitive answer and is reported unchanged, unless its body stalls until the timeout, which counts as a lost response. An error raised before the request is sent, such as an unsupported protocol or an invalid axios option, is also a definite failure (`src/api/writeOutcome.ts`). The one replay a POST still gets is after a 401: the token is refreshed and the request is sent once more, which is safe because a 401 means nothing was applied. Covered by `tests/api-client-retry.test.ts` and `tests/clientArrivalOutcome.test.ts`.

### Unreadable 2xx replies are errors

An HTTP 2xx reply whose body is not valid JSON (an HTML page, an empty body, truncated JSON) is rejected in `MindbodyApiClient.request` before any tool sees it. It is never reported as an empty list or cached. The error names the method and path only, never the query string, search text, client IDs or any part of the body. A POST is sent once, is not retried, and its error says the write may already have been applied by the server with the same reconcile advice as a failed write above. A GET that receives an unreadable 2xx is also not retried. Valid JSON without the expected list (`{}` or `null`) is outside this check. Covered by `tests/api-client-unreadable.test.ts`.

## Authentication

> **Investigating per-user OAuth:** Mindbody's Identity OAuth flow (distinct from the legacy
> source-credential user token described below) is being evaluated for multi-user MCP access.
> See [`docs/oauth-investigation.md`](oauth-investigation.md) for live findings and the local probe.

The server uses OAuth 2.0 for authentication:

1. **Initial Token Request**: Uses API key and source credentials
2. **Token Caching**: Tokens cached until 1 minute before expiration
3. **Automatic Refresh**: Expired tokens automatically refreshed
4. **Error Recovery**: 401 errors trigger token refresh

Required credentials:
- `MINDBODY_API_KEY`: Your API key from Mindbody
- `MINDBODY_SITE_ID`: Your site ID (use -99 for sandbox)
- `MINDBODY_SOURCE_NAME`: Source credentials username
- `MINDBODY_SOURCE_PASSWORD`: Source credentials password

### The staff usertoken is not optional in practice

The OpenAPI spec marks the `authorization` header as optional on every
endpoint. In practice most client-data reads **require** it: without a staff
usertoken they return **HTTP 200 with empty collections** instead of an auth
error. Verified on the sandbox (2026-10-26, site `-99`):

| Request | Result |
|---|---|
| `GET /client/clients` with `Api-Key` + `SiteId` only | `200` — `Clients: []`, `TotalResults: 0` |
| Same request plus `Authorization: Bearer <usertoken>` | `200` — 4,465 clients |

So an empty client, visit or membership list **from the raw API** can mean one of
two things: the site has no such records, **or** the request carried no staff
usertoken. The degradation is endpoint-specific: it was verified on
`GET /client/clients` (empty without a token, 4,465 rows with one), while
`GET /client/clientcompleteinfo` returns full data with the API key alone
(verified 2026-10-27). Treat "works without a token" as something to verify per
endpoint, never to assume.

**This server never relies on that distinction.** Every request builds its
headers through `mindbodyAuth.getAuthHeaders()` ([`src/api/client.ts`](../src/api/client.ts)),
which awaits `getUserToken()` and throws `MindbodyAuthError` when
`POST /usertoken/issue` is refused, does not answer within 30 seconds or answers
without an `AccessToken`, or the source credentials are unset. That
error is marked non-retryable, so no request is sent with the API key alone and
the failure is loud:

```
MindbodyAuthError: Mindbody user token request failed (<status>): <Mindbody message>
```

Consequently an empty collection returned by a tool means the API answered an
authenticated call — not that the token was missing. `tests/auth-fail-closed.test.ts`
asserts this. If a tool call fails with the error above, the causes observed so
far are `Unsupported IP Address …` (the sandbox API key allow-lists IPs; add
the egress IP in the Mindbody developer portal) and `Staff user was not found
for this site` (the source credentials are not a staff user of the site in the
`SiteId` header). `scripts/mb-auth-check.ps1` / `.sh` re-probes this in one command.

## Error Codes

| Code | Description | Action |
|------|-------------|--------|
| 101 | Invalid credentials | Check API key and source credentials |
| 102 | Invalid site ID | Verify site ID is correct |
| 201 | Teacher not found | Check spelling, ensure teacher is active |
| 301 | Invalid date format | Use YYYY-MM-DD format |
| 401 | Unauthorized | Token expired, will auto-refresh |
| 429 | Rate limit exceeded | Wait and retry, check cache settings |
| 500 | Server error | A GET was already retried 3 times. A POST was not retried: reconcile first (see below) |

## Pricing map (checkout service by stylist title)

Mindbody prices the same session differently by stylist title (for example "Highlights & Finish" for an Emerging stylist vs a Director). The catalogue does not say which service a session type books, so the server keeps a local map instead of guessing from names.

- **File.** `<MINDBODY_PRICING_MAP_DIR>/pricing.<siteId>.json`, keyed by the configured `MINDBODY_SITE_ID`. Holds `staff` (staff ID to title) and `sessionTypeServices` (session type ID, then title, to single-visit service ID). It is read on every call, so an edit takes effect immediately. A sibling `.bak` keeps the previous version and `pricing.<siteId>.audit.jsonl` logs each change. Keep the directory outside the repository: the file holds staff IDs and pay-relevant titles.
- **Titles.** `emerging`, `stylist`, `senior`, `creative`, `director`. "Davy" is a stylist's personal price list in the catalogue, not a title.
- **Writes.** `setStylistTier` and `setSessionTypeService` are ungated until RBAC exists. Staff IDs must be on the live staff list; services must be offered for the session type and be single-visit. Writes in one process are queued; a write whose file changed since it was read (another process, or a hand edit) fails as a conflict and is not saved, so re-read and retry. If the map is saved but the audit log cannot be written, the call succeeds and the result carries `auditWarning`; that change has no audit entry, and repeating the call does not restore it.
- **Checkout.** `resolveCheckoutService(staffId, sessionTypeId)` returns `resolved` with the `serviceId` to pass as the cart item's `metadata.id`, and the live price. Any other status is a reason to stop and ask, never to fall back to a default title.

| `status` | Meaning |
|----------|---------|
| `resolved` | Title and service found, and the service is still offered in the live catalogue as a single visit |
| `map_absent` | `MINDBODY_PRICING_MAP_DIR` unset, or no file for this site yet |
| `map_invalid` | File fails validation (bad title, wrong site ID, non-numeric key) |
| `no_tier` | The staff member has no title in the map |
| `no_service_mapping` | The title has no service for this session type |
| `service_not_in_catalogue` | The mapped service is no longer offered for the session type |
| `service_not_single_visit` | The mapped service is a multi-visit pack in the live catalogue, after a hand edit of the map or a change to the service. The result carries its `count` |
