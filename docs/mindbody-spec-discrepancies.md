# Mindbody API: code vs spec vs sandbox reconciliation

Date: 2026-10-17. Sandbox site: `-99`. Read-only audit; no source files were changed.

> **Layout note, 2026-10-27.** The client tools were split out of
> `src/tools/clientManagement.ts` into `clientProfile.ts`, `clientAccount.ts` and
> `clientActivity.ts`; `clientManagement.ts` is now a named-export barrel. Line
> anchors below point at the pre-split file and are kept as the audit's evidence
> trail — map the tool name, not the line number.

## Summary

| Verdict | Call sites |
|---|---|
| OK | 16 |
| CODE-BUG (code disagrees with spec; sandbox agrees with spec) | 28 |
| SPEC-BUG only (sandbox disagrees with spec; code already works around it) | 2 |
| UNVERIFIED | 0 |
| **Total call sites** | **46** |

Distinct findings: **30 code bugs** (section C), **12 spec issues to raise with Mindbody** (section D), **4 unverified items** (section E). No call site is wholly unverified, but four individual findings could not be confirmed against the sandbox and are marked as such in C and D. A call site can carry both a code bug and a spec bug; the table in section B shows the primary verdict and notes the secondary one.

One finding has since been fixed and verified live, and is kept here for provenance rather than deleted: **C-23** (`purchaseContract` reading a `ClientContract` object the response does not contain). Doing so also closed **E-3**, which existed only because the runtime shape could not be probed.

Headline items:

- Eleven read tools map response fields that do not exist in either the spec or the sandbox, so parts of their output are always empty or undefined: waitlist entries, class schedules, packages, products, contracts, client contracts, client account balances, client visits, locations, sites, schedule items.
- Three request shapes are silently ignored by the sandbox because the parameter names are not in the spec: `Days` on active session times, `IgnorePrepFinishBuffer` on schedule items, plural `LocationIds`/`SessionTypeIds` on staff. One (`SessionTypeIds` on resources) makes the sandbox return HTTP 500.
- `purchaseContract` read a `ClientContract` object that the spec response does not contain, so a successful purchase was reported as a failure. **Fixed 2026-10-20 (C-23)** and confirmed against the sandbox.
- `getContracts` can omit the spec-required `locationId`; the sandbox answers HTTP 400.
- The sandbox matches the working-tree spec for every response model probed (the only extra fields are `Program.ScheduleOffset` and `Program.ScheduleOffsetEnd`). The committed spec is older and lacks `SessionTypeActiveSessionTimes`. *(Status 2026-10-18: "the committed spec" no longer describes a separate older file — the refreshed spec is now committed and is the one this audit was run against. See the status note in section A.)*

## A. Method and scope

**Spec.** `docs/openapi.json`, Swagger 2.0, paths under `/public/v{version}/...`, schemas under `#/definitions`. Two versions were relevant because the working tree carried an uncommitted refresh of the file:

> **Status update, 2026-10-18.** The refresh audited here is now committed
> (spec-pair commit `6af1d36`), and Gate 16 in `scripts/check-gates.sh`
> verifies it offline on every commit. The digests below are recorded for
> provenance; the SHA-256 is the authoritative one, because it is what
> `docs/openapi.lock` holds and what Gate 16 compares.
>
> **The SHA-256 every verdict in this document depends on:**
> `970ffa101a254868290056081b062ee128c74b04d880190aa1605bfbb0068941`
> (SHA-256, 759,319 bytes, also served unauthenticated at
> `https://api.mindbodyonline.com/public/v6/swagger/doc`).
> **If the file in front of you does not hash to this value, the verdicts below
> do not describe it and must be re-derived** — a SHA change triggers a re-run
> of this reconciliation, not a routine sync. See the drift policy under Gate 16
> in [`docs/quality-gates.md`](quality-gates.md).

| Version | Algorithm | Digest |
|---|---|---|
| Working tree (audited against) | **SHA-1** (`shasum`, historical — this is the digest earlier briefs quoted) | `a1e5abfd939ad4b6205e753e6f4acc460e47ce69` |
| Working tree (audited against) | **SHA-256** (authoritative; what `docs/openapi.lock` holds) | `970ffa101a254868290056081b062ee128c74b04d880190aa1605bfbb0068941` |
| Committed at `HEAD` at audit time (`67e0b11`) | **SHA-1** (historical) | `b1652cb00ea213038fa3889e5bc6fd40c2255308` |
| Committed at `HEAD` at audit time (`67e0b11`) | **SHA-256** (historical) | `063ac47ab4cb7630081be74157e5ec02194161fe5404ccc9d714b10c6e0638df` |

Two algorithms were in circulation for one file, which is how verification goes
wrong. Prefer SHA-256 everywhere; every SHA-1 above is a historical reference
and is labelled as such.

The working-tree refresh adds, among other things, `GetActiveSessionTimesResponse.SessionTypeActiveSessionTimes`, `Staff.Active`, `request.includeInactive` on `GET /staff/staff`, `ClientCreditCard.CardId`, `AddClientToClassRequest.AutoAssignSpot` and `request.excludeTypeTakenDescriptions` on `GET /client/clientvisits`. Everything below is checked against the working-tree file, whose bytes are now the committed `docs/openapi.json`.

**Code scanned.** Every `fetchAllPages(...)`, `client.get(...)` and `client.post(...)` in `src/**/*.ts`, plus the token call in `src/api/auth.ts`. Forty-six call sites across seven tool files, `src/utils/siteTime.ts` and `src/api/auth.ts`. Line numbers are from the working tree as of this audit, which is the pre-fix revision now committed as `f21ad01`; three other sessions were editing the checkout, and `src/tools/enrollmentManagement.ts`, `src/tools/siteManagement.ts` and `src/utils/siteTime.ts` changed while the audit ran. Their rows were re-read after the change. The section-C fixes landed after this audit and moved many of these lines: read a `file:line` here as a pointer into `f21ad01`, not into the fixed tree, and prefer the file-and-path in the same row to locate the call site.

**Checks per call site.** (1) Path and method exist in the spec. (2) Every request parameter or body field the code sends exists in the spec with the right name and type. (3) Every response field the code reads exists in the spec's response definition. (4) Spec-required parameters the code can omit.

**Sandbox probing.** Credentials from the repo `.env` (`MINDBODY_TEST_*`, copied into `MINDBODY_*` in the probe process; values never printed). Probe scripts lived under `/tmp/mbprobe/` and used the repo's `src/api/auth.ts` for headers, with axios directly so that HTTP status and error bodies could be captured. Only GET requests were made, plus POSTs with `Test: true` on endpoints whose request schema documents a `Test` flag. `POST /class/substituteclassteacher` has no `Test` flag and was not called. Query arrays were sent as repeated keys (`collectionFormat: multi`), which is also how axios sends them from `fetchAllPages`.

Evidence below quotes the request (minus auth), the HTTP status and the response keys or a trimmed sample. Only IDs appear; no names, emails or phone numbers.

**Key probe facts used repeatedly.**

| Probe | Result |
|---|---|
| Unknown query parameters | Ignored silently on every endpoint tried, except `GET /site/resources` with `SessionTypeIds`, which returns HTTP 500 |
| Query parameter name casing | Case-insensitive (`ClassId` works for `request.classID`; `ClientIds` for `request.clientIDs`) |
| `Test: true` on `POST /client/addclient` | HTTP 400 `Test mode is not allowed for this endpoint. (InvalidParameter)` |
| Sandbox response models vs working-tree spec | Identical key sets for all 38 model samples captured, except `Program` (two extra keys) |

## B. All call sites

Verdict key: OK, CODE-BUG, SPEC-BUG, UNVERIFIED. "C-n" and "D-n" refer to entries in sections C and D.

| # | File:line | Method and path | Verdict | Notes |
|---|---|---|---|---|
| 1 | `src/api/auth.ts:45` | POST `/usertoken/issue` | OK | Body `Username`, `Password`; reads `AccessToken`, `Expires`. Sandbox 200. |
| 2 | `src/utils/siteTime.ts:57` (read by `src/tools/siteManagement.ts:33-57`) | GET `/site/sites` | CODE-BUG | Sends `SiteIds`; response `Sites` matches spec. `getSitesTool` reads `Currency`, `ESI`, `TotalLocations`; spec and sandbox have `CurrencyIsoCode` and neither of the others (C-26). |
| 3 | `src/tools/appointmentManagement.ts:50` | GET `/appointment/staffappointments` | CODE-BUG | Request OK (`ClientId` singular). Reads `Client`, `SessionType`, `Location` objects and `Confirmed`, none in spec or sandbox (C-1). Hidden cancelled appointments: D-4. |
| 4 | `src/tools/appointmentManagement.ts:124` | POST `/appointment/addappointment` | CODE-BUG | Body OK. Reads `Appointment.SessionType.Name` and `Appointment.Location.Name`, not in spec; always `''` (C-2). |
| 5 | `src/tools/appointmentManagement.ts:217` | POST `/appointment/updateappointment` | OK | Body OK (`ExecutePayment` no longer sent). Reads `Appointment.Id/Status/StartDateTime/EndDateTime/Staff`. Sandbox 200 with `Test: true`. |
| 6 | `src/tools/appointmentManagement.ts:379` | GET `/appointment/staffappointments` | OK | Cancellation lookup. Sends `AppointmentIds`, `ClientId`, dates; reads `Id`, `ClientId`, `StartDateTime`, `Status`. All in spec; `AppointmentIds` and `ClientId` filters verified to narrow results. |
| 7 | `src/tools/appointmentManagement.ts:422` | POST `/appointment/updateappointment` | OK | `Execute: cancel|latecancel`, `SendEmail`. In spec enum. |
| 8 | `src/tools/appointmentManagement.ts:483` | GET `/appointment/bookableitems` | OK | `SessionTypeIds` required and always sent. Reads `Availabilities` (spec key). Reads only spec fields: `Id`, `Staff`, `SessionType`, `Location`, `StartDateTime`, `EndDateTime` and `BookableEndDateTime`. The fallback reads of fields not in spec (`ScheduledItemId`, `StaffId`, `StartTime` and similar), `IsAvailable` and `IsSingleSessionBookable` are gone. |
| 9 | `src/tools/appointmentManagement.ts:541` | GET `/appointment/activesessiontimes` | CODE-BUG | `Days` is not a spec parameter; sandbox ignores it (C-3). Response handling matches working-tree spec; committed spec lacks `SessionTypeActiveSessionTimes` (D-1). |
| 10 | `src/tools/appointmentManagement.ts:608` | GET `/appointment/scheduleitems` | CODE-BUG | `IgnorePrepFinishBuffer` is not in spec (`request.ignorePrepFinishTimes` is). Reads `IsAvailable`, `Unavailable`, `SessionType`, `Location` on `Appointment`, none in spec (C-4, C-5). |
| 11 | `src/tools/classManagement.ts:60` | GET `/class/classes` | CODE-BUG | Request OK. Reads `IsSubstitute`; spec and sandbox have `Substitute` (C-6). |
| 12 | `src/tools/classManagement.ts:121` | GET `/class/classdescriptions` | CODE-BUG | Reads `ImageUrl`; spec and sandbox have `ImageURL` (C-7). |
| 13 | `src/tools/classManagement.ts:156` | POST `/class/addclienttoclass` | CODE-BUG | Body OK. Reads `PaymentRequired` and `ServicePaymentInfo`, not in spec; sandbox `Test: true` response has only `Visit` (C-8). |
| 14 | `src/tools/classManagement.ts:193` | POST `/class/removeclientfromclass` | OK | `ClientId`, `ClassId`, `LateCancel` all in spec. |
| 15 | `src/tools/classManagement.ts:235` | GET `/class/waitlistentries` | CODE-BUG | Request names OK. Reads `ClassName`, `ClientId`, `ClientName`, `EnrollmentDatetime`, `RequestDatetime`, `Position`; spec has `ClassSchedule`, `Client`, `EnrollmentDateForward`, `RequestDateTime`, no position (C-9). Endpoint refuses a call with no filter (C-10). |
| 16 | `src/tools/classManagement.ts:281` | POST `/class/substituteclassteacher` | CODE-BUG | Sends `SubstituteStaffId` and `SubstituteStaffName`, not in spec; spec `StaffId` is the substitute, code sends the original teacher. Reads `Class.SubstituteTeacher`, not in spec (C-11). Static only; no `Test` flag (E-1). |
| 17 | `src/tools/classManagement.ts:334` | GET `/class/classschedules` | CODE-BUG | Reads `DayOfWeek`, `IsActive`; spec and sandbox have `DaySunday`..`DaySaturday`, `IsAvailable` (C-12). |
| 18 | `src/tools/classManagement.ts:404` | GET `/class/classvisits` | CODE-BUG | `ClassId` accepted for `request.classID` (verified). Reads `Visit.Client`, `FirstName`, `LastName`, `Email`, `Phone`, `Location` on each visit; `Visit` has only `ClientId`, `LocationId` (C-13). |
| 19 | `src/tools/clientManagement.ts:44` | GET `/client/clients` | CODE-BUG | `ClientIds` accepted for `request.clientIDs` (verified). Treats `LiabilityRelease` as an object; it is a boolean, the object is `Liability` (C-14). |
| 20 | `src/tools/clientManagement.ts:139` | POST `/client/addclient` | SPEC-BUG | Sends `BirthDate` (spec) plus `Birthday`, `Street`, `MobileNumber` (not in spec) as a workaround for the sandbox demanding `Birthday` (D-5). Not probeable: `Test` refused (E-2). |
| 21 | `src/tools/clientManagement.ts:210` | POST `/client/updateclient` | SPEC-BUG | Body shape OK (`Client` wrapper required, verified). `CrossRegionalUpdate: false` is required on `-99` (D-6). |
| 22 | `src/tools/clientManagement.ts:269` | GET `/client/clientvisits` | CODE-BUG | Reads `Location.Name` and `Staff.Name`; `Visit` has only `LocationId`, `StaffId`. Output is always `'Unknown'` (C-15). |
| 23 | `src/tools/clientManagement.ts:340` | GET `/client/activeclientmemberships` | CODE-BUG | `Program` is a `Program` object in spec and sandbox; the tool returns it in a field typed `string` (C-16). |
| 24 | `src/tools/clientManagement.ts:378` | POST `/client/addarrival` | OK | Body OK. Reads `ArrivalAdded` (spec) and `Message` (not in spec, guarded by fallback). Sandbox `Test: true` 200 `{ArrivalAdded, ClientService}`. |
| 25 | `src/tools/clientManagement.ts:411` | GET `/client/clientaccountbalances` | CODE-BUG | Reads `ClientCreditCards[]` with `Balance`; spec and sandbox have a single `ClientCreditCard` object with no balance (C-17). |
| 26 | `src/tools/clientManagement.ts:448` | GET `/client/clientcontracts` | CODE-BUG | Reads `Description`, `SoldDate`, `Balance`, `ContractType`; none in `ClientContract` (C-18). |
| 27 | `src/tools/enrollmentManagement.ts:74` | GET `/class/classes` | OK | `ClassIds`, dates, `HideCanceledClasses`; reads `Id`, `ClassScheduleId`, `ClassDescription.Program.ScheduleType`, `Staff`, `Location`. All in spec. |
| 28 | `src/tools/enrollmentManagement.ts:139` | GET `/enrollment/enrollments` | OK | Current version sends only spec filters and maps the `ClassSchedule` shape. (The earlier version sent `SemesterIds`/`CourseIds`, which the sandbox ignores, and read non-existent fields; superseded during this audit.) |
| 29 | `src/tools/enrollmentManagement.ts:225` | POST `/enrollment/addclienttoenrollment` | OK | `ClassScheduleId` singular, `EnrollDateForward`, `EnrollOpen`, `Test`. Sandbox `Test: true` 200 with a `ClassSchedule` body; the plural `ClassScheduleIds` form is refused with `MissingRequiredFields` (verified). |
| 30 | `src/tools/enrollmentManagement.ts:311` | GET `/client/clientschedule` | OK | `IncludeWaitlistEntries`; reads `VisitWithWaitlistInfo` fields and `WaitlistInfo.WaitlistId`. Sandbox keys match spec. |
| 31 | `src/tools/enrollmentManagement.ts:522` | GET `/client/clientschedule` | OK | Same as row 30. |
| 32 | `src/tools/enrollmentManagement.ts:563` | POST `/class/removeclientfromclass` | OK | Adds `VisitId`, `SendEmail`, `Test`; all in spec. |
| 33 | `src/tools/salesManagement.ts:32` | GET `/sale/services` | CODE-BUG | Request OK (`SessionTypeIds` plural filters; verified). Reads `SessionTypeId` and `Prerequisite`, not in `Service`; always undefined (C-19). Singular `SessionTypeId` ignored: D-7. |
| 34 | `src/tools/salesManagement.ts:88` | GET `/sale/packages` | CODE-BUG | `ClassScheduleId` not in spec; sandbox ignores it. Reads `Count`, `Price`, `OnlinePrice`, `TaxIncluded`, `Active`, `ProductId`; `Package` has none (C-20). |
| 35 | `src/tools/salesManagement.ts:146` | GET `/sale/products` | CODE-BUG | `CategoryIds` typed string in code, integer in spec (numeric strings work). Reads `Description`, `Category`, `Subcategory`, `SellOnline`; none in `Product` (C-21). |
| 36 | `src/tools/salesManagement.ts:334` | POST `/sale/checkoutshoppingcart` | CODE-BUG | Body OK. Reads `CartItems[].Name`, `UnitPrice`, `TaxAmount`, `Total`; `CartItem` has `Item`, `DiscountAmount`, `Quantity`, `Id`, `VisitIds`, `AppointmentIds`, `Appointments` (C-22). `Appointments` description vs type and empty reconciliation list: D-8. |
| 37 | `src/tools/salesManagement.ts` | POST `/sale/purchasecontract` | RESOLVED 2026-10-20 | Body OK. Read `response.ClientContract.*`; the spec response is flat (`ClientContractId`, `ContractId`, `Totals`, ...). Fixed as C-23 and confirmed against the sandbox, which also closed E-3. |
| 38 | `src/tools/salesManagement.ts:482` | GET `/sale/contracts` | CODE-BUG | `request.locationId` is spec-required; code can omit it; sandbox 400 (C-24). Reads `ContractType`, `LocationId`, `AutopaySchedule.PaymentAmount`, `IntroOffer.{Id,Name,Price}`; `IntroOffer` is a string (C-25). |
| 39 | `src/tools/siteManagement.ts:119` | GET `/site/locations` | CODE-BUG | Reads `AdditionalImageURLs[].Id/Name` (they are strings) and `BusinessHours` (not in spec or sandbox) (C-27). |
| 40 | `src/tools/siteManagement.ts:176` | GET `/site/programs` | OK | Request and reads in spec. Sandbox adds undocumented `ScheduleOffset`, `ScheduleOffsetEnd` (D-3). |
| 41 | `src/tools/siteManagement.ts:214` | GET `/site/resources` | CODE-BUG | Sends `SessionTypeIds`, `LocationId`, `StartDateTime`, `EndDateTime`; spec has `locationIds`, `programIds`, `resourceIds`, `scheduleTypes`, `includeInactive`. `SessionTypeIds` makes the sandbox return HTTP 500 (C-28). Response untyped in spec (D-2). |
| 42 | `src/tools/siteManagement.ts:261` | GET `/site/sessiontypes` | CODE-BUG | `ProgramIds` accepted for `request.programIDs`. Reads `DefaultTimeLengthType`, not in spec or sandbox (C-29). |
| 43 | `src/tools/siteManagement.ts:325` | GET `/staff/staff` | CODE-BUG | Sends `SessionTypeIds`, `LocationIds` (plural); spec has singular `sessionTypeId`, `locationId`; sandbox ignores the plural forms. Reads `isMale`; spec has `IsMale` (C-30). |
| 44 | `src/tools/siteManagement.ts:373` | GET `/site/activationcode` | OK | Reads `ActivationCode`, `ActivationLink`. Sandbox 200, same keys. |
| 45 | `src/tools/teacherSchedule.ts:32` | GET `/staff/staff` | OK | No filters; reads `Name`, `FirstName`, `LastName`, `Id`, `Email`. |
| 46 | `src/tools/teacherSchedule.ts:83` | GET `/class/classes` | CODE-BUG | Same `IsSubstitute` read as row 11 (C-6). |

Tally: OK 16 (rows 1, 5, 6, 7, 8, 14, 24, 27, 28, 29, 30, 31, 32, 40, 44, 45), CODE-BUG 28, SPEC-BUG 2 (rows 20, 21), UNVERIFIED 0. Total 46.

## C. Code bugs

Each entry: the wrong field(s), the correct field(s), evidence, and a one-line fix. **Status:** every entry in this section was implemented on the branch that carries this document (`fix/sandbox-observed-behaviour`). The audit text below describes the pre-fix state it was written against, now committed as `f21ad01`; the `file:line` pointers belong to that revision.

### C-1. `getStaffAppointments` reads client, session type and location objects that `Appointment` does not carry

- **File:** `src/tools/appointmentManagement.ts:63-85`
- **Wrong:** `apt.Client.FirstName/LastName/Email/MobilePhone`, `apt.SessionType.Name`, `apt.Location.Name`, `apt.Confirmed`
- **Correct:** `Appointment` (`#/definitions/Mindbody.PublicApi.Dto.Models.V6.Appointment`) has `ClientId`, `SessionTypeId`, `LocationId`, `StaffId`, `Staff`, `Status` and no `Confirmed`. Confirmation is `Status === 'Confirmed'`.
- **Evidence:** `GET /appointment/staffappointments?StartDate=-60d&EndDate=+60d&Limit=200&Offset=0` → 200. Row keys: `GenderPreference, Duration, ProviderId, Id, Status, StartDateTime, EndDateTime, Notes, StaffRequested, ProgramId, SessionTypeId, LocationId, StaffId, Staff, ClientId, FirstAppointment, IsWaitlist, WaitlistEntryId, ClientServiceId, Resources, AddOns, OnlineDescription`. `hasClientObj: false, hasSessionTypeObj: false, hasLocationObj: false, hasConfirmed: false`. A row with `Status: "Confirmed"` has no `Confirmed` key. Embedded `Staff` has only `Id, FirstName, LastName, DisplayName`.
- **Effect:** `clientName`, `clientEmail`, `clientPhone`, `confirmed` are always undefined; `sessionTypeName`, `locationName` are always `''`.
- **Fix:** Drop the object reads; derive `confirmed` from `Status`; resolve names through `/site/sessiontypes` and `/site/locations` (both cached) if names are wanted.

### C-2. `addAppointment` reads `SessionType.Name` and `Location.Name` from the returned appointment

- **File:** `src/tools/appointmentManagement.ts:146-147`
- **Wrong:** `response.Appointment.SessionType?.Name`, `response.Appointment.Location?.Name`
- **Correct:** `Appointment.SessionTypeId`, `Appointment.LocationId` (same model as C-1).
- **Evidence:** Same model keys as C-1; the sandbox `updateappointment` response (`Test: true`) returned the identical key set.
- **Fix:** Return the IDs, or look names up as in C-1.

### C-3. `getActiveSessionTimes` sends `Days`, which the API does not define

- **File:** `src/tools/appointmentManagement.ts:547`
- **Wrong:** `Days: days`
- **Correct:** `GET /appointment/activesessiontimes` accepts only `request.endTime, request.limit, request.offset, request.scheduleType, request.sessionTypeIds, request.startTime`.
- **Evidence:** `ScheduleType=All` → 200, `ActiveSessionTimes.length = 200`. `ScheduleType=All&Days=Monday` → 200, 200 rows. `ScheduleType=All&Days=Nonsense` → 200, 200 rows. The parameter changes nothing and is never rejected.
- **Fix:** Remove the `days` parameter from the tool and its MCP schema (`src/index.ts:678`), or filter client-side if day-of-week filtering is a real need.

### C-4. `getScheduleItems` sends `IgnorePrepFinishBuffer`; the spec parameter is `ignorePrepFinishTimes`

- **File:** `src/tools/appointmentManagement.ts:614`
- **Wrong:** `IgnorePrepFinishBuffer`
- **Correct:** `request.ignorePrepFinishTimes` (boolean)
- **Evidence:** Spec parameter list for the path. Sandbox accepts both names with 200 (unknown names are ignored), so the user's flag has no effect today.
- **Fix:** Rename the key to `IgnorePrepFinishTimes`.

### C-5. `getScheduleItems` reads availability fields and objects that `Appointment` does not have

- **File:** `src/tools/appointmentManagement.ts:619-633`
- **Wrong:** `apt.IsAvailable`, `apt.Unavailable`, `apt.SessionType?.Id/Name`, `apt.Location?.Id/Name`
- **Correct:** `GetScheduleItemsResponse.StaffMembers[]` is `Staff`, whose `Appointments[]` are `Appointment` (`SessionTypeId`, `LocationId`, `Status`), `Availabilities[]` are `Availability` and `Unavailabilities[]` are `Unavailability` (`Id, StartDateTime, EndDateTime, Description`).
- **Evidence:** `GET /appointment/scheduleitems?StaffIds=<30 appointment instructors>&StartDate=-30d&EndDate=+30d` → 200, 30 staff. First appointment keys as in C-1; `SessionType: undefined, SessionTypeId: 200, Location: undefined, LocationId: 1, Status: "NoShow"`. Availability keys: `Id, Staff, SessionType, Programs, StartDateTime, EndDateTime, BookableEndDateTime, Location, PrepTime, FinishTime, IsMasked, ShowPublic, ResourceAvailabilities`. Unavailability keys: `Id, StartDateTime, EndDateTime, Description`.
- **Effect:** `isAvailable`/`isUnavailable` are always undefined, names always undefined, and availability/unavailability blocks are dropped entirely.
- **Fix:** Emit three lists (appointments, availabilities, unavailabilities) using the spec field names.

### C-6. `getClasses` and `getTeacherSchedule` read `IsSubstitute`; the field is `Substitute`

- **Files:** `src/tools/classManagement.ts:78`, `src/tools/teacherSchedule.ts:96`, type in `src/types/mindbody.ts`
- **Wrong:** `cls.IsSubstitute`
- **Correct:** `Class.Substitute` (boolean)
- **Evidence:** `GET /class/classes` 200 rows over ±30 days: `anyIsSubstituteKey: false, anySubstituteKey: true, substituteTrueCount: 15`.
- **Fix:** Read `Substitute` and rename the TypeScript field.

### C-7. `getClassDescriptions` reads `ImageUrl`; the field is `ImageURL`

- **File:** `src/tools/classManagement.ts:129`
- **Evidence:** `GET /class/classdescriptions` → keys `Description, Id, ImageURL, LastUpdated, Level, Name, Notes, Prereq, Program, SessionType, Category, CategoryId, Subcategory, SubcategoryId`.
- **Fix:** Read `ImageURL`.

### C-8. `addClientToClass` reads `PaymentRequired` and `ServicePaymentInfo`, which the response does not contain

- **File:** `src/tools/classManagement.ts:170-171`
- **Correct:** `AddClientToClassResponse` has only `Visit` (`AddClientToClassVisit`).
- **Evidence:** `POST /class/addclienttoclass` `{ClientId, ClassId: 18223, RequirePayment: false, Waitlist: false, Test: true}` → 200, top keys `["Visit"]`, `hasPaymentRequired: false, hasServicePaymentInfo: false`.
- **Fix:** Remove `requiresPayment`/`amountDue` from the result, or derive them from `Visit.ServiceId == null`.

### C-9. `getWaitlistEntries` maps a flat shape that the API does not return

- **File:** `src/tools/classManagement.ts:244-253`
- **Wrong:** `ClassName`, `ClientId`, `ClientName`, `EnrollmentDatetime`, `RequestDatetime`, `Position`
- **Correct:** `WaitlistEntry` has `Id, ClassId, ClassDate, ClassSchedule (ClassSchedule), Client (Client), EnrollmentDateForward, RequestDateTime, VisitRefNo, Web`. There is no position field; `GET /client/clientschedule` exposes `WaitlistInfo.WaitlistOrderNumber` per client instead.
- **Evidence:** `GET /class/waitlistentries?ClassScheduleIds=<22 ids>` → 200, 21 entries. Entry keys exactly as the spec. Code-field probe on the first entry: `RequestDateTime` present, `ClassDate` present, `ClassId: 0`; `ClassName`, `ClientId`, `ClientName`, `EnrollmentDatetime`, `RequestDatetime`, `Position` all undefined.
- **Effect:** Six of eight output fields are always undefined.
- **Fix:** Map `entry.Client.Id`, `entry.Client.FirstName/LastName`, `entry.ClassSchedule.ClassDescription.Name`, `entry.RequestDateTime`, `entry.EnrollmentDateForward`; drop `position` or document it as unavailable here.

### C-10. `getWaitlistEntries` can send a request the API refuses

- **File:** `src/tools/classManagement.ts:233-242`
- **Problem:** All three filters are optional in the tool, but the endpoint requires at least one of `ClassScheduleIds, ClientIds, WaitlistEntryIds, ClassIds`.
- **Evidence:** `GET /class/waitlistentries?Limit=200&Offset=0` → 400 `At least one of the following parameters must be passed: ClassScheduleIds, ClientIds, WaitlistEntryIds, ClassIds (MissingRequiredFields)`.
- **Fix:** Validate that at least one filter is present before calling, and say so in the MCP schema.

### C-11. `substituteClassTeacher` sends a body the spec does not define and misassigns `StaffId`

- **File:** `src/tools/classManagement.ts:281-300`
- **Wrong:** `StaffId: originalTeacherId`, `SubstituteStaffId`, `SubstituteStaffName`; reads `response.Class.SubstituteTeacher`
- **Correct:** `SubstituteClassTeacherRequest` = `ClassId, StaffId, OverrideConflicts, SendClientEmail, SendOriginalTeacherEmail, SendSubstituteTeacherEmail`. `StaffId` is documented as "The staff ID of the teacher to substitute", i.e. the incoming teacher; the original is implied by the class. The response `SubstituteTeacherClass` has `Staff` and a boolean `Substitute`, no `SubstituteTeacher`.
- **Evidence:** Static (spec only). Not probed: the request has no `Test` flag and the call would write.
- **Effect:** As written the call either fails or substitutes the original teacher with themselves, and never reports the substitute's name.
- **Fix:** Send `{ClassId, StaffId: substituteTeacherId}`; read `Class.Staff` and `Class.Substitute`; drop the unused name parameter.

### C-12. `getClassSchedules` reads `DayOfWeek` and `IsActive`

- **File:** `src/tools/classManagement.ts:349,354`
- **Correct:** `ClassSchedule` has seven booleans `DaySunday`..`DaySaturday` and `IsAvailable`.
- **Evidence:** `GET /class/classschedules` → 200, keys `Classes, Clients, Course, SemesterId, IsAvailable, Id, ClassDescription, DaySunday, DayMonday, DayTuesday, DayWednesday, DayThursday, DayFriday, DaySaturday, AllowOpenEnrollment, AllowDateForwardEnrollment, StartTime, EndTime, StartDate, EndDate, Staff, Location, FrequencyType, FrequencyInterval`. Sample: `DayMonday: true, DaySunday: false, IsAvailable: false`.
- **Fix:** Build `days: string[]` from the seven flags (as `enrollmentManagement.ts:scheduledDays` already does) and expose `isAvailable`.

### C-13. `getClassVisits` reads client and location objects off each `Visit`

- **File:** `src/tools/classManagement.ts:420-438`
- **Wrong:** `visit.Client.*`, `visit.FirstName`, `visit.LastName`, `visit.Email`, `visit.Phone`, `visit.Location.*`, `visit.LocationName`
- **Correct:** `Visit` carries `ClientId`, `ClientUniqueId`, `ClientPhotoUrl`, `LocationId`, `StaffId`, `Service (ClientService)`, `ServiceId`, `ServiceName`.
- **Evidence:** `GET /class/classvisits?ClassId=17941` → 200, 4 visits. Visit keys match the spec `Visit` list exactly; `hasClientObj: false`, `Location: undefined`, `LocationId: 1`, `ServiceId: 100234199`.
- **Effect:** `clientFirstName`, `clientLastName` are always `''`; `clientEmail`, `clientPhone`, `locationName` always undefined.
- **Fix:** Return IDs only, or batch-resolve names with `/client/clients?ClientIds=...`.

### C-14. `getClients` treats `LiabilityRelease` as an object

- **File:** `src/tools/clientManagement.ts:68-71`
- **Wrong:** `client.LiabilityRelease.IsReleased`, `.AgreementDate`
- **Correct:** `LiabilityRelease` is a boolean; the object is `Liability { AgreementDate, IsReleased, ReleasedBy }`.
- **Evidence:** `GET /client/clients?Limit=50` → `liabilityReleaseTypes: ["boolean"]`, `liabilityObjKeys: ["AgreementDate","IsReleased","ReleasedBy"]`.
- **Effect:** `liability.isReleased` and `agreedDate` are undefined whenever the boolean is true, and the whole block is absent when it is false.
- **Fix:** Read `client.Liability`.

### C-15. `getClientVisits` reads `Location.Name` and `Staff.Name` from `Visit`

- **File:** `src/tools/clientManagement.ts:284-285`
- **Correct:** `Visit.LocationId`, `Visit.StaffId` only.
- **Evidence:** `GET /client/clientvisits?ClientId=<id>&StartDate=-365d&EndDate=today` → 200. Keys as spec; sample `LocationId: 1, StaffId: 100000296`; no `Location`/`Staff` keys.
- **Effect:** Every visit reports `location: 'Unknown'`, `instructor: 'Unknown'`, and the three summaries group everything under `Unknown`.
- **Fix:** Resolve IDs through the cached `/site/locations` and `/staff/staff` lists.

### C-16. `getClientMemberships` returns `Program` as if it were a string

- **File:** `src/tools/clientManagement.ts:355`
- **Correct:** `ClientMembership.Program` is a `Program` object.
- **Evidence:** `GET /client/activeclientmemberships?ClientId=<id>` → `programType: "object"` with keys `Id, Name, ScheduleType, ...`.
- **Fix:** Return `membership.Program?.Name` (and optionally the ID).

### C-17. `getClientAccountBalances` reads `ClientCreditCards[]` and `Balance`

- **File:** `src/tools/clientManagement.ts:419-423`
- **Correct:** `Client.ClientCreditCard` is a single `ClientCreditCard { Address, CardHolder, CardId, CardNumber, CardType, City, ExpMonth, ExpYear, LastFour, PostalCode, State }`. No balance per card exists in the spec.
- **Evidence:** `GET /client/clientaccountbalances?ClientIds=<id>` → 200, `hasClientCreditCards: false, hasClientCreditCard: true`.
- **Effect:** `creditCardBalances` is always `[]`.
- **Fix:** Return `accountBalance` plus the single stored card's `CardType`/`LastFour`; drop the per-card balance.

### C-18. `getClientContracts` reads fields that `ClientContract` does not have

- **File:** `src/tools/clientManagement.ts:453-464`
- **Wrong:** `Description`, `SoldDate`, `Balance`, `ContractType`
- **Correct:** `ClientContract` has `AgreementDate, AutoRenewClientContractID, AutoRenewing, AutopayStatus, ContractAutoRenewed, ContractID, ContractName, ContractText, EndDate, FirstAutoPay, Id, IsMonthToMonth, LastAutoPay, MinimumCommitmentEndDate, MinimumCommitmentUnit, MinimumCommitmentValue, NormalAutoPay, OriginationLocationId, PayerClientId, SiteId, StartDate, TerminationDate, UpcomingAutopayEvents`.
- **Evidence:** `GET /client/clientcontracts?ClientId=<id>` → 200, 1 contract, keys exactly as spec; `AgreementDate: "2026-10-04T00:00:00"`, `AutopayStatus: "Active"`.
- **Fix:** Map `AgreementDate` as the sold date, add `ContractID`, `AutoRenewing`, `IsMonthToMonth`, `TerminationDate`; drop the four phantom fields.

### C-19. `getServices` reads `SessionTypeId` and `Prerequisite`

- **File:** `src/tools/salesManagement.ts:51,57`
- **Correct:** `Service` has no per-service session type or prerequisite field. Session-type applicability is a request filter (`sessionTypeIds`). `Service.Priority` is a string, `High`, `Medium` or `Low`.
- **Evidence:** `GET /sale/services` 21 rows: `hasSessionTypeId: false, hasPrerequisite: false`.
- **Fix:** Drop both output fields.
- **Related:** the spec types `Service.Priority` as the string `"High"`, `"Medium"` or `"Low"`. The tool once coerced it with `Number()`, which turned it into `NaN`; it now passes the string through.

### C-20. `getPackages` sends an undefined filter and reads six phantom fields

- **File:** `src/tools/salesManagement.ts:91,99-105`
- **Wrong request:** `ClassScheduleId` (spec: `locationId, packageIds, sellOnline, limit, offset`).
- **Wrong reads:** `Count`, `Price`, `OnlinePrice`, `TaxIncluded`, `Active`, `ProductId`.
- **Correct:** `Package { DiscountPercentage, Id, Name, Products[], SellOnline, Services[] }`; prices and counts live on the nested `Services[]`/`Products[]`.
- **Evidence:** `GET /sale/packages` → keys `Id, Name, DiscountPercentage, SellOnline, Services, Products`. `ClassScheduleId=999999` still returns 1 package; `PackageIds=999999` returns 0.
- **Fix:** Replace `classScheduleId` with `packageIds`/`sellOnline`; compute `classCount`/`price` from `Services[]`.

### C-21. `getProducts` reads `Description`, `Category`, `Subcategory`, `SellOnline`

- **File:** `src/tools/salesManagement.ts:162-169`
- **Correct:** `Product` has `ShortDescription`, `LongDescription`, `CategoryId`, `SubCategoryId`, `SecondaryCategoryId`; no name fields for categories and no `SellOnline` flag on the row (it is a request filter).
- **Evidence:** `GET /sale/products` 41 rows: `hasDescription: false, hasCategory: false, hasSubcategory: false, hasSellOnline: false, hasShortDescription: true`. `CategoryIds` as `"32"` and as `32` both return 8 rows, so the string typing is tolerated.
- **Fix:** Map `ShortDescription`/`LongDescription`, `CategoryId`/`SubCategoryId`; type `categoryIds` as numbers; drop `sellOnline` from the row.

### C-22. `checkoutShoppingCart` reads item name and money fields that `CartItem` does not carry

- **File:** `src/tools/salesManagement.ts:352-361`
- **Wrong:** `item.Name`, `item.UnitPrice`, `item.TaxAmount`, `item.Total`
- **Correct:** `CompletedSale.CartItem { Item (ItemBase), DiscountAmount, Quantity, Id, VisitIds, AppointmentIds, Appointments }`. Name and price are on `Item` (`Item.Name`, `Item.Price`, `Item.OnlinePrice`, `Item.TaxRate`); the cart carries `SubTotal`, `TaxTotal`, `GrandTotal`.
- **Evidence:** `POST /sale/checkoutshoppingcart` `{ClientId, Test: true, Items: [{Item: {Type: 'Service', Metadata: {Id: '1403'}}, Quantity: 1}], Payments: [{Type: 'Comp', Metadata: {Amount: <price>}}], InStore: true, SendEmail: false}` → 200. `CartItems[0]` keys `Item, DiscountAmount, VisitIds, AppointmentIds, Appointments, Id, Quantity`; `Item` keys `Id, Name, Count, OnlinePrice, Price, TaxRate, ProductId, ProgramId, TaxIncluded`.
- **Fix:** Read `item.Item.Name`, `item.Item.Price`; compute line tax from `TaxRate` or omit; `total` from `Price * Quantity - DiscountAmount`.

### C-23. `purchaseContract` reads a `ClientContract` object that the response does not contain — RESOLVED 2026-10-20

- **File:** `src/tools/salesManagement.ts` (`purchaseContractTool`)
- **Correct:** `PurchaseContractResponse { ClientId, UniqueClientId, LocationId, ContractId, ClientContractId, Totals, PaymentProcessingFailures }`.
- **Evidence (as audited):** Static. The sandbox refused the call before producing a body (`At least one of the following parameters must be passed: CreditCardInfo, StoredCardInfo, UseDirectDebit, UseAccountCredit`), so the runtime shape was unprobeable — see E-3.
- **Effect:** On a real success `response.ClientContract.Id` throws, the `catch` returns `success: false`, and the purchase is reported as failed although it committed.
- **Resolution:** The refusal was itself the finding's cause. `UseAccountCredit` is a boolean that bills the client's account balance, not a payment instrument; sending it (`purchaseContract` now exposes `useAccountCredit`) makes the sandbox accept the call. The tool then returned a 200 whose body was flat, exactly as the spec says, so the mapping now reads `ClientContractId`, `ContractId`, `LocationId` and `Totals.{SubTotal,Discount,Tax,Total}` — the throw path never fires.
- **Verified live:** `-99`, 2026-10-20, through the MCP tool end to end: HTTP 200, `ClientContractId` 16045 (contract 347), read back through `getClientContracts` as `Id` 16045 with `AutopayStatus: "Active"`. This closes **E-3** as well.

### C-24. `getContracts` can omit the required `LocationId`

- **File:** `src/tools/salesManagement.ts:483-487`; MCP schema makes `locationId` optional
- **Evidence:** `GET /sale/contracts?Limit=200&Offset=0` → 400 `LocationId is a required parameter. (MissingRequiredFields)`. With `LocationId=1` → 200, 11 contracts.
- **Fix:** Make `locationId` required in the tool and schema, or default it to the first location from the cached `/site/locations`.

### C-25. `getContracts` reads `ContractType`, `LocationId`, `AutopaySchedule.PaymentAmount` and treats `IntroOffer` as an object

- **File:** `src/tools/salesManagement.ts:498-510`
- **Correct:** `Contract` has no `ContractType` or `LocationId`; `AutopaySchedule { FrequencyType, FrequencyValue, FrequencyTimeUnit }`; `IntroOffer` is a string; the money fields are `FirstPaymentAmountTotal`, `RecurringPaymentAmountTotal`, `TotalContractAmountTotal`.
- **Evidence:** `GET /sale/contracts?LocationId=1` → `hasLocationId: false, contractTypeField: false`, `introOfferValues: ["None", "NewAndReturningConsumer"]`, `autopaySample: {FrequencyType: "SetNumberOfAutopays", FrequencyValue: 1, FrequencyTimeUnit: "Monthly"}`.
- **Fix:** Map `introOffer` as a string, `autopaySchedule` with the three real fields plus `RecurringPaymentAmountTotal`, and drop `contractType`/`locationId`.

### C-26. `getSites` reads `Currency`, `ESI`, `TotalLocations`

- **File:** `src/tools/siteManagement.ts:51-56`
- **Correct:** `Site.CurrencyIsoCode`; no `ESI` or `TotalLocations` in the spec.
- **Evidence:** `GET /site/sites` → site keys `AcceptsAmericanExpress, AcceptsDiscover, AcceptsMasterCard, AcceptsVisa, AllowsDashboardAccess, ContactEmail, Description, Id, LogoUrl, Name, PageColor1-4, PricingLevel, SmsPackageEnabled, TaxInclusivePrices, CurrencyIsoCode, CountryCode, TimeZone, AcceptsDirectDebit, LeadChannels, PerStaffPricing`. Sample `CurrencyIsoCode: "USD"`.
- **Fix:** Read `CurrencyIsoCode`; drop `esi`; compute `totalLocations` from `/site/locations` if needed.

### C-27. `getLocations` builds `facilities` from image URLs and reads a non-existent `BusinessHours`

- **File:** `src/tools/siteManagement.ts:119-132`
- **Correct:** `Location.AdditionalImageURLs` is `string[]`; `Amenities[]` is `{Id, Name}`; there is no business-hours field on `Location` in the spec (active hours come from `/appointment/activesessiontimes`).
- **Evidence:** `GET /site/locations` → `additionalImageURLsType: "string"`, `amenityKeys: ["Id","Name"]`, `hasBusinessHours: false`.
- **Effect:** `facilities` is a list of `{id: undefined, name: undefined}`; `businessHours` is always undefined.
- **Fix:** Expose `imageUrls: string[]`; drop `facilities` and `businessHours`.

### C-28. `getResources` sends four parameters the endpoint does not define; one of them crashes the sandbox

- **File:** `src/tools/siteManagement.ts:216-219`
- **Wrong:** `SessionTypeIds`, `LocationId`, `StartDateTime`, `EndDateTime`
- **Correct:** `request.includeInactive, request.locationIds, request.programIds, request.resourceIds, request.scheduleTypes, request.limit, request.offset`.
- **Evidence:** `GET /site/resources?SessionTypeIds=999&LocationId=999&...` → **500** `Something went wrong. Please try again. (Unknown)`. `SessionTypeIds=999` alone → 500. `LocationId=999` alone → 200 (2 rows, versus 8 unfiltered, so the sandbox appears to coerce `LocationId` into `locationIds`). Dates alone → 200, 8 rows (ignored). `LocationIds=999` (spec) → 200, 8 rows; `ResourceIds=<first id>` → 200, 8 rows. The spec filters did not narrow on `-99` either, see D-2.
- **Fix:** Send `LocationIds`, `ProgramIds`, `ResourceIds`, `ScheduleTypes`, `IncludeInactive`; remove session type and date filters from the tool.

### C-29. `getSessionTypes` reads `DefaultTimeLengthType`

- **File:** `src/tools/siteManagement.ts:273`
- **Correct:** `SessionType { AvailableForAddOn, Category, CategoryId, DefaultTimeLength, Id, Name, NumDeducted, OnlineDescription, ProgramId, ResourceRequired, StaffTimeLength, Subcategory, SubcategoryId, Type }`.
- **Evidence:** `GET /site/sessiontypes` → keys exactly as the spec; no `DefaultTimeLengthType`.
- **Fix:** Drop `defaultDurationType`; optionally add `staffTimeLength`, `resourceRequired`.

### C-30. `getStaff` sends plural location and session-type filters and reads `isMale`

- **File:** `src/tools/siteManagement.ts:327-331, 352`
- **Wrong:** `SessionTypeIds`, `LocationIds`, `member.isMale`
- **Correct:** `request.sessionTypeId` and `request.locationId` (singular; both require `startDateTime`), `Staff.IsMale`.
- **Evidence:** `GET /staff/staff?LocationIds=999&SessionTypeIds=999` → 200, 141 staff (all). `StaffIds=999` → 0. Staff keys contain `IsMale`, not `isMale` (`hasIsMale: true, has_isMale: false`).
- **Effect:** The two filters never narrow; `isMale` is always undefined.
- **Fix:** Accept single `locationId`/`sessionTypeId` with `startDateTime`, or filter client-side; read `IsMale`.

### C-31. `ClientMembership.IconCode` was typed `number`; the wire value is a string — RESOLVED 2026-10-20

- **File:** `src/tools/clientManagement.ts:418`.
- **Wrong:** `IconCode` typed `number`, conflating it with `Client.MembershipIcon` (an `integer`).
- **Correct:** `ClientMembership.IconCode` is `string` — "text code that represents the `MembershipIcon`"; the integer is the separate `Client.MembershipIcon` field.
- **Evidence:** Live `-99` probe of `GET /client/activeclientmemberships` → `IconCode: "6"` (string), `MembershipIcon: 6` (integer), `Program` an object.
- **Fix:** `IconCode` typed `string` across `src/`; test fixtures updated to `"4"`/`"0"`.

## D. Spec issues to raise with Mindbody

Each entry: endpoint, what the spec says (JSON pointer), what the sandbox does, impact, and a paragraph ready to send.

**Status:** D-1 through D-10 were raised with Mindbody support by email on 2026-10-18; D-9 is recorded for completeness only and is not a report. Entries added after that date (D-11 onward, F-2 and F-3) were not raised by that email; see each entry for its write-up.

### D-1. `GET /appointment/activesessiontimes`: `SessionTypeActiveSessionTimes` missing from the published response schema

**Resolved in this repository.** The refreshed spec, now committed as `f21ad01` and pinned in `docs/openapi.lock`, carries `SessionTypeActiveSessionTimes`. The finding remains valid against the older published Swagger document, so the write-up below is kept for that audience.

- **Spec:** The committed `docs/openapi.json` at audit time (`b1652cb0…`, **SHA-1**; SHA-256 `063ac47a…`, since replaced — see the status note in section A) defines `#/definitions/Mindbody.PublicApi.Dto.Models.V6.AppointmentController.GetActiveSessionTimesResponse` with only `PaginationResponse` and `ActiveSessionTimes: string[]`. The refresh adds `SessionTypeActiveSessionTimes: SessionTypeActiveSessionTimes[]` with the description "Omitted when `SessionTypeIds` is not supplied."
- **Sandbox:** `ScheduleType=All` → `{PaginationResponse, ActiveSessionTimes}` (216 strings, e.g. `"05:00:00"`). `SessionTypeIds=23,41` → `{PaginationResponse, ActiveSessionTimes, SessionTypeActiveSessionTimes: [{SessionTypeId: 23, ActiveSessionTimes: ["06:00:00", "06:30:00", ...]}, ...]}`. `ActiveSessionTimes` is an array of plain strings in both cases.
- **Impact:** Clients built from the older published spec cannot know the per-session-type grid exists. The code already handles both.
- **Write-up:** "GET /public/v6/appointment/activesessiontimes returns an undocumented top-level `SessionTypeActiveSessionTimes` array (`[{SessionTypeId, ActiveSessionTimes: string[]}]`) whenever `SessionTypeIds` is supplied. The Swagger document served for v6 defines `GetActiveSessionTimesResponse` with only `PaginationResponse` and `ActiveSessionTimes`. Please add the property and note that `ActiveSessionTimes` are `HH:MM:SS` strings, not objects."

### D-2. `GET /site/resources`: 200 response has no schema; filters do not narrow; unknown parameter crashes

- **Spec:** `#/paths/~1public~1v{version}~1site~1resources/get/responses/200/schema` is `{"type": "object"}`; no list key, no `Resource` model is referenced.
- **Sandbox:** Returns `{PaginationResponse, Resources: [{Id, Name}]}` (matches `ResourceSlim`). `LocationIds=999` and `ResourceIds=<existing id>` both return all 8 rows, so the documented filters do nothing on `-99`. An undocumented `SessionTypeIds` parameter produces HTTP 500 `Something went wrong. Please try again. (Unknown)`.
- **Impact:** Cannot validate the response against the spec; the pagination gate relies on an undocumented key.
- **Write-up:** "GET /public/v6/site/resources is documented with an untyped 200 body. The live response is `{ PaginationResponse, Resources: ResourceSlim[] }`. Please publish a `GetResourcesResponse` definition. Two further observations on the sandbox: the `request.locationIds` and `request.resourceIds` filters return the full list regardless of value, and passing an unrecognised query parameter named `SessionTypeIds` returns HTTP 500 rather than being ignored like every other unknown parameter."

### D-3. `Program` returns undocumented `ScheduleOffset` and `ScheduleOffsetEnd`

- **Spec:** `#/definitions/Mindbody.PublicApi.Dto.Models.V6.Program` has `CancelOffset, ContentFormats, Id, Name, PricingRelationships, ScheduleType`.
- **Sandbox:** `GET /site/programs` rows carry two extra keys, `ScheduleOffset` and `ScheduleOffsetEnd`.
- **Impact:** Low; strict validators flag the extra fields.
- **Write-up:** "GET /public/v6/site/programs returns `ScheduleOffset` and `ScheduleOffsetEnd` on each Program, neither of which is in the published `Program` definition. Please document them."

### D-4. `GET /appointment/staffappointments` never returns cancelled appointments

- **Spec:** `#/definitions/...Appointment/properties/Status/description` lists `Cancelled` and `LateCancelled` among the possible values. The endpoint description says only "Returns a list of appointments by staff member"; no filter on status is documented and no exclusion is mentioned.
- **Sandbox:** All 6,919 appointments in a ±730-day window were paged through: `NoShow 3375, Completed 1950, Arrived 418, Booked 1019, Confirmed 157`, zero `Cancelled`/`LateCancelled`. The repo's live tier, which cancels an appointment it just booked, records that the row is "no longer returned by getStaffAppointments" afterwards (`tests/live/README.md`, "Sandbox facts").
- **Impact:** Any read-back of a cancellation must treat "absent" as "cancelled". `cancelAppointmentsTool` already does. Consequently its `Cancelled`/`LateCancelled` status refusal is defence in depth: a re-cancel hits `not found for this client` first. `Arrived` rows *are* returned (418 in the audit), and `cancelAppointmentsTool` refuses them by decision (`docs/API.md`, "Arrived appointments").
- **Write-up:** "GET /public/v6/appointment/staffappointments omits appointments whose status is Cancelled or LateCancelled, although `Appointment.Status` documents both values and the endpoint documents no status filter or exclusion. After `POST /appointment/updateappointment` with `Execute: cancel` the appointment disappears from the list instead of being returned with `Status: Cancelled`. Please document this (or add a parameter to include cancelled rows)."

### D-5. `POST /client/addclient` demands `Birthday`, a field that is not in the request schema

- **Spec:** `#/definitions/...ClientController.AddClientRequest/required` is `["FirstName", "LastName"]`; the date-of-birth property is `BirthDate`.
- **Sandbox:** Could not be reproduced in this audit because `Test: true` is refused on this endpoint (`Test mode is not allowed for this endpoint. (InvalidParameter)`). The repo's authenticated live run on `-99` recorded `The following are required: Birthday (Code: MissingRequiredFields)` when no date of birth was sent (`tests/live/mindbody-live.e2e.ts:883`, `tests/live/README.md:312`).
- **Impact:** Environment-specific (a site setting). The error names `Birthday`, a field that does not exist in the schema; the code sends both `BirthDate` and `Birthday` to be safe.
- **Write-up:** "On site -99, POST /public/v6/client/addclient without a date of birth answers `The following are required: Birthday (MissingRequiredFields)`. The published `AddClientRequest` has no `Birthday` property (the field is `BirthDate`) and lists only `FirstName` and `LastName` as required. Please align the validation message with the schema field name, and document that required client fields are site-configurable. Separately, `Test: true` is rejected on this endpoint although `AddClientRequest.Test` is documented."

### D-6. `POST /client/updateclient` fails by default on a single-site subscriber

- **Spec:** `#/definitions/...ClientController.UpdateClientRequest/properties/CrossRegionalUpdate`: "When `true`, the updated information is propagated to all of the region's sites ... If the subscriber belongs to a region that is not enabled ... the request is handled as a single-site update" (no default stated; the sandbox treats it as `true`).
- **Sandbox:** `{Client: {Id, FirstName}, Test: true}` → 400 `The current site does not belong to a region. If you are attempting to update a client at a single site, set CrossRegionalUpdate to false. (ValidationFailed)`. Same body with `CrossRegionalUpdate: false` → 200 `{Client}`. Top-level fields without the `Client` wrapper → 400 `Client (MissingRequiredFields)`.
- **Impact:** Every caller that follows the schema literally fails on a non-regional site. The code sends `false`.
- **E2E stub:** `tests/support/mindbody-stub.ts` refuses a missing or `true` `CrossRegionalUpdate` with the observed message's first sentence but code `InvalidParameter`. That code is a stub choice, not the sandbox's `ValidationFailed`.
- **Write-up:** "POST /public/v6/client/updateclient rejects requests from a site that is not in a region unless `CrossRegionalUpdate: false` is sent explicitly, with `The current site does not belong to a region`. The documentation for `CrossRegionalUpdate` says a non-enabled region falls back to a single-site update and states no default. Please default the flag to `false` for non-regional sites, or document that it must be sent."

### D-7. `GET /sale/services`: singular `SessionTypeId` is silently ignored

- **Spec:** The documented filter is `request.sessionTypeIds` (array). No singular form exists.
- **Sandbox:** Unfiltered → 21 services. `SessionTypeId=23` → 21 (ignored). `SessionTypeIds=23` → 1 (`"1395"`). Same behaviour everywhere: unknown query names are dropped without error.
- **Impact:** A typo in a filter name returns the full list with HTTP 200. Not strictly a spec defect; worth a note in the developer guide.
- **Write-up:** "Unknown query parameters are silently ignored across the v6 API (e.g. `SessionTypeId` on GET /sale/services returns the unfiltered list). Consider rejecting unrecognised parameters, or documenting this behaviour, since a mis-cased or mis-pluralised filter currently degrades to a full-table read with a 200."

### D-8. `CheckoutShoppingCart`: `CartItem.Appointments` description contradicts its type, and reconciliation lists come back empty

- **Spec:** `#/definitions/...SaleController.CompletedSale.CartItem/properties/Appointments` is described as "The IDs of the appointments that were reconciled by this cart item" but typed `array` of `#/definitions/...Appointment`. A sibling `AppointmentIds` ("Gets or sets the item.") also exists.
- **Sandbox:** `Test: true` checkout without `AppointmentIds` → `Appointments: [], AppointmentIds: [], VisitIds: []`. The repo's financial live run (`tests/live/README.md`, "A reconciling checkout is accepted" and "Latest financial run") sent a real `AppointmentIds: [<booked id>]`, the sale committed and the appointment read back as `Completed`, yet `CartItems[].Appointments`, `CartItems[].AppointmentIds` and the top-level `Appointments` were all empty.
- **Impact:** The response gives no confirmation of which appointment a sale reconciled; callers must re-read the appointment.
- **Write-up:** "In `CheckoutShoppingCartResponse`, `CartItem.Appointments` is documented as a list of IDs but typed as `Appointment[]`, and `CartItem.AppointmentIds` has the placeholder description 'Gets or sets the item.' On site -99 a committed sale with `AppointmentIds: [<id>]` reconciles the appointment (it reads back as Completed) but both lists and the top-level `Appointments` array are returned empty. Please fix the descriptions and populate the reconciliation lists."

### D-9. `GET /client/clientenrollments` does not exist

- **Spec:** No such path. The enrollment client view is `GET /client/clientschedule` (`VisitWithWaitlistInfo[]`).
- **Sandbox:** `GET /public/v6/client/clientenrollments` → HTTP 404 with an HTML body.
- **Impact:** Earlier versions of this server called the path; the current code reads `/client/clientschedule`. Nothing to raise with Mindbody beyond confirming that no enrollment-specific client endpoint is planned.

### D-10. `POST /client/addclient` refuses `Test`; `POST /sale/purchasecontract` will not test without a payment parameter

- **Spec:** Both request definitions document `Test: boolean` ("input information is validated, but not committed").
- **Sandbox:** `addclient` with `Test: true` → 400 `Test mode is not allowed for this endpoint. (InvalidParameter)`, so the flag cannot be used there at all. `purchasecontract` with `Test: true` and no payment parameter → 400 `At least one of the following parameters must be passed: CreditCardInfo, StoredCardInfo, UseDirectDebit, UseAccountCredit`; `Test` does not stand alone. With one supplied it does behave as documented: `Test: true` + `UseAccountCredit: true` → 200, `ClientContractId: null`, `Totals.Total: 0`, and nothing committed — verified 2026-10-20 for payloads with and without `StartDate`, and with `SendNotifications`.
- **Write-up:** "`AddClientRequest.Test` is documented but the endpoint answers `Test mode is not allowed for this endpoint`. Please either honour the flag or remove it from the schema. For `PurchaseContractRequest`, `Test: true` still demands one of the four payment parameters, so a dry run cannot be expressed without naming a payment method — and naming a real one requires credentials a test environment cannot hold. Either let `Test` stand alone, or document that a payment parameter must be supplied and is not used when `Test` is true."

### D-11. `GET /sale/sales` and `GET /client/clientpurchases`: `SaleDateTime` is the site-local sale date joined to a UTC time of day

- **Spec:** `Sale.SaleDateTime` is `date-time`; `request.startSaleDateTime`/`request.endSaleDateTime` are date-times. Mindbody date-times are documented as site-local with no offset. `Sale.OriginalSaleDateTime` is "The date and time the item was sold originally."
- **Shape:** every `SaleDateTime` ends in `Z`, and `SaleDate` is its date part at midnight with `Z`. The stamp is **not** an instant: the date is the site's calendar date and the time of day is UTC.
- **Time of day is UTC, sandbox (2026-10-29, `-99`, America/Los_Angeles, issue #35):** a $1 checkout made between 15:17:53 and 15:17:57 UTC read back from `GET /sale/sales` (200) as `2026-10-29T15:17:57Z`. The site clock read 08:17:57.
- **Time of day is UTC, production (2026-11-29, read-only, a UTC+8 site):** `GET /sale/sales` over one day's window (200) returned a time of day of 07:25 for a sale whose receipt reads 15:25 local. `GET /client/clientpurchases` (`ClientId`, `StartDate`, `EndDate`, `SaleId`; 200) returned the same `SaleDateTime`. After the fix, `getSales` and `getClientPurchases` both reported 15:25 on that date (read-only run, 2026-11-29).
- **The date is the site's date, sandbox (2026-11-30, `-99`, read-only):** `GET /sale/sales?StartSaleDateTime=<day>T00:00:00&EndSaleDateTime=<day>T23:59:59&Limit=200` for each day from 2026-11-01 to 2026-11-11 (200, 761 sales). A stamp of 00:00-07:59 is, if its date is the site's, an evening in Los Angeles that is already the next day in UTC. Every such row has an `OriginalSaleDateTime` later than its stamp, nine of them by exactly 24 hours. No row stamped 08:00-23:59 is 24 hours apart, and on the nine, sale `Id` order agrees with `OriginalSaleDateTime`, not with the stamp. The other rows that differ, in both bands, are later by 3 to 14 whole days, which reads as back-dating (not checked).
- **The date is the site's date, production (2026-11-29, read-only, the same request per day over 30 days):** the mirror image, east of UTC. The rows with `OriginalSaleDateTime` exactly 24 hours before the stamp were all stamped as made after local midnight, when the UTC date is still the previous one. Every row stamped in that period was one of them, no other row had an earlier `OriginalSaleDateTime`, and sale `Id` order agrees with it. They fall in a narrow period, so they may all come from one automated process (not checked).
- **Strength of the date evidence:** it rests on reading `OriginalSaleDateTime` as the moment of the sale, which its description and sale `Id` order support. No sale made at a known time, with differing UTC and site dates, has been observed.
- **Date filter:** compares against `SaleDate` and ignores the time (sandbox 2026-11-11: a window `T00:00:00`-`T00:59:59` returns the whole day, and `T12:00:00`-`T23:59:59` returns nothing). On production every row of a one-day window carried that day, so a window selects site-local days.
- **Earlier readings (corrected 2026-11-29, issue #100):** this entry said the whole value was site-local and the `Z` spurious, and both tools only stripped the `Z`, reporting times shifted by the site's UTC offset. It rested on the date part always equalling `SaleDate`, which does not show the zone of the time. A 2026-10-29 comment on #35 read the whole stamp as UTC, and so concluded that the filter matches the UTC date. The time was right; the date rows above show the date is the site's.
- **Impact:** `getSales` and `getClientPurchases` keep the date and convert the time of day to the site zone (`saleStampConverter`, `src/utils/siteTime.ts`). If the zone cannot be resolved the call fails. `getSales` sends `T00:00:00`-`T23:59:59`. Time-of-day filtering is not possible. Both tool descriptions say `saleDateTime` is site-local and must not be converted (#132).
- **The 2026-12-02 report (#132) was a stale process:** the loopback production sidecar had been started on 2026-11-30 at 14:51 HKT, before #105 merged at 21:10 HKT, without `--watch`. Its `getSales` for one day returned UTC times of day; after restarting from master the same read-only request returned Hong Kong business-hour values (+8). The conversion needed no code change.
- **Limit:** on a site with daylight saving, the first and last hours of the day the clocks go back carry the same stamp. The tools report the earlier one, so a sale late that evening reads as just after midnight at the start of the day.
- **Risk if the wire changes:** the converter assumes the D-11 shape. If Mindbody starts sending a true UTC instant with `Z`, every sale stamped 16:00-23:59Z would be misdated by 24 hours; the call site, not the helper, would need to change. No probe has seen that shape.
- **Not verified:** a sale made on a day the clocks change (the conversion applies the offset in force at the sale's moment, which is reasoned, not observed); a timed sale whose UTC and site dates differ, on either environment; an after-midnight sale through `/client/clientpurchases`; sales created through the API on production.
- **Write-up:** "GET /public/v6/sale/sales returns SaleDateTime as the site-local sale date combined with a UTC time of day and a trailing `Z`. The result is not a valid instant: whenever the UTC and site dates differ, it is 24 hours wrong. Please return either a correct UTC instant or a site-local date-time without `Z`. StartSaleDateTime/EndSaleDateTime also filter on the sale date only, ignoring the time component; please document that."

### D-12. `GET /sale/sales`: `TotalResults` counts sale-payment pairs while `Offset` counts sales

- **Spec:** `PaginationResponse.TotalResults` is the "Total number of results in dataset"; the same schema uses "results" for `PageSize`, a row count. `Offset`/`Limit` index the `Sales` list.
- **Sandbox (2026-10-29, `-99`, read-only counts, issue #36):** `TotalResults` equals the sum of `Payments.length` over the sales in the window, not the number of sales. 2026-10-01 to 10-29: 2,554 sales, 2,568 pairs, the total equals the pair count on every day. 2026-10-16: 130 sales, 138 pairs, `TotalResults: 138`; walking the day once per `PaymentMethodId` returned the same 130 sales, so nothing is missing. The empty page past the last sale reports `TotalResults: 0`, while every non-empty page in the same walk reports the full count. Whether a sale with no payments counts is not verified.
- **Production (2026-11-29, read-only, staff token, one 30-day window):** the same behaviour. `TotalResults` equalled the sum of `Payments.length`, not the number of sales, on every non-empty page, and the empty page past the last sale reported `0`. Every sale in the window had at least one payment, so the payment-less case is still unverified. `PaymentMethodId` was not probed on production.
- **Impact:** `getSales` reads the endpoint with `fetchAllPages` `ignoreTotalResults`, so the walk ends on the first short page (`Offset` advancing by sales received) and the reported total is never compared with the sales. Trusting it, a split-payment window throws: the walk reaches an empty page short of the pair total, and the pager keeps the total from the pages with rows whatever that page reports (before PR #99, the sandbox's `0` on the last page let the walk pass). If payment-less sales make the pair count smaller than the sale count, the walk stops at the pair count and truncates silently. `tests/salesHistory.test.ts` ("pair-counted TotalResults") covers the three page shapes: the empty last page repeating the pair total, the same page reporting `0`, and a pair count smaller than the sale count. `totalSales` is the number of sales returned.
- **Outstanding is human outreach, not a code change.** Production behaviour was confirmed read-only on 2026-11-29 (one 30-day window, staff token). `getSales` ignores the total and `totalSales` counts sales returned, so there is no code defect left to fix here. The blocker is external: a person must send the write-up below to Mindbody and record their answer in this section and in issue #36. Still unverified: the unit with `PaymentMethodId` set on production (`getSales` does not send it), and whether a sale with no payments counts towards the total.
- **Write-up:** "GET /public/v6/sale/sales reports PaginationResponse.TotalResults as the number of sale-payment pairs (a sale paid by two methods counts twice), while Offset and Limit count sales, and the empty page past the end reports TotalResults 0. Which unit is intended? With PaymentMethodId set, does it count matching sales or matching payments? Does a sale with no payments count? Please make TotalResults count Sales rows, or document the unit."

### D-14. `POST /appointment/updateappointment` cancellation echoes placeholder dates, and a placeholder status on `cancel`

- **Spec:** `UpdateAppointmentResponse.Appointment` is an `Appointment`, whose `Status` documents `Cancelled`/`LateCancelled` and whose `StartDateTime` is the appointment's start.
- **Sandbox (2026-11-17, `-99`, issue #82):** appointment `100046531`, booked for `2026-11-19T06:30`, was un-arrived and then cancelled with `POST /appointment/updateappointment` (`{AppointmentId: 100046531, Execute: "cancel", SendEmail: false}`, HTTP 200). The response carried `Appointment: {Status: "NoShow", StartDateTime: "0001-01-01T00:00:00"}`. A read-back via `GET /appointment/staffappointments` (`AppointmentIds: [100046531]`, `2026-11-18`..`2026-11-21`, 200) returned no rows, which is how a real cancellation appears here (D-4). The cancel landed; only the echoed values were placeholders.
- **Sandbox (2026-12-01, `-99`, issue #82 follow-up):** appointment `100046496`, booked for `2026-12-02T06:00`, was late-cancelled with `{AppointmentId: 100046496, Execute: "latecancel", SendEmail: false}` (HTTP 200). The response carried `Appointment: {Status: "LateCancelled", StartDateTime: "0001-01-01T00:00:00", EndDateTime: "0001-01-01T00:00:00"}`. The cancel landed — the same read-back returns no rows (D-4). The status is correct here; only the dates are placeholders.
- **Impact:** `cancelAppointments` used to copy those two fields into `cancelled[]`, so callers — including `cancelClientBooking`'s `receipt.toolResult` — were told the client was a no-show at year 1. The fallback to `Cancelled`/`LateCancelled` and the verified start never fired because the fields were present.
- **Code:** on a successful cancel POST, report the requested outcome (`Cancelled`, or `LateCancelled` for `lateCancel: true`) and the start time from the row the guards verified. The response's `Status`/`StartDateTime` are not used. Pinned by the `D-14:` test.
- **Scope:** the year-1 `StartDateTime`/`EndDateTime` are echoed by both `Execute: cancel` and `Execute: latecancel`; the placeholder status (`NoShow`) has only been seen with `cancel` — `latecancel` echoes the correct `LateCancelled`. The other `updateappointment` transitions are faithful: un-arriving `100046531` (2026-11-17) and rescheduling `100046495` from `2026-12-02T06:00` to `2026-12-03T06:30` (2026-12-01) both returned the persisted status and start. No transition here is left unverified.

### D-15. `GET /sale/sales`: `SaleId` alone only searches the API's recent window

- **Spec:** `request.saleId` — "The sale ID associated with the particular item. It Filters results to the requested sale ID." `request.startSaleDateTime`/`request.endSaleDateTime` filter by date and time, and neither documents a default window.
- **Production (2026-12-05, read-only, staff token, production sales data; the ids are withheld as record identifiers):** `GET /sale/sales?SaleId=<id>` (200) for a sale that exists on 2026-11-02 returned `{Sales: [], PaginationResponse: {TotalResults: 0}}`. The same id with `StartSaleDateTime=2026-11-02T00:00:00&EndSaleDateTime=2026-11-02T23:59:59` (200) returned `TotalResults: 1` and the sale. `GET /sale/sales?SaleId=<id>` for a sale made the previous day returned `TotalResults: 1` unbounded. `GET /sale/sales?Limit=100` with no bounds (200) returned rows from only one day, the most recent day with sales; the unbounded window is short, but this probe does not measure its length.
- **Shape:** Unbounded, `SaleId` does not search the whole history: it searches only the API's recent window and answers an empty 200 for an older sale instead of an error. Pairing `SaleId` with a `StartSaleDateTime`/`EndSaleDateTime` that contains the sale is the reliable form.
- **Impact:** A lookup by id alone silently reports a real sale as missing, and an empty collection is indistinguishable from a wrong id. `getSale` always sends `SaleId` with the given site-local day's full bounds, keeps only the row carrying that id, and throws a not-found error naming the id and day when the pair matches nothing. An ambiguous response with the id twice is refused. `saleDateTime` is converted as D-11.
- **Not verified:** the length of the recent window; whether the sandbox behaves the same (only production was probed); and a multi-day `StartSaleDateTime`/`EndSaleDateTime` range — the accommodation was probed with one day's bounds, which is what `getSale` sends.
- **Write-up:** "GET /public/v6/sale/sales with SaleId set but no StartSaleDateTime/EndSaleDateTime only searches a recent window and returns HTTP 200 with TotalResults 0 for a sale that exists outside it. Either search the whole history when SaleId is given, or document the default date window. A caller cannot tell a missing sale from a wrong id."

### F-2. Missing staff usertoken degrades client reads to a silent empty 200

**Found:** 2026-10-26, while probing `GET /client/clientcompleteinfo` (the
probe behind the `getClientCompleteInfo` parameter extension).

**Spec.** Every endpoint declares the `authorization` header — "A staff user
authorization token" — with `required: false`, and does not say what happens
when it is omitted.

**Sandbox, site -99.** With only the `Api-Key` and `SiteId` headers:

```
GET /client/clients            → 200 {Clients: [], PaginationResponse: {TotalResults: 0}}
GET /client/clients (Bearer)   → 200 {Clients: [4,465 rows…], PaginationResponse: {TotalResults: 4465}}
```

Same IP, same API key, same site; the only difference is the usertoken. The
unauthenticated-in-effect call answers **200 with an empty list**, not 401/403,
so a caller cannot distinguish "no clients exist" from "no staff token
presented". `POST /usertoken/issue` also fails with distinct messages per cause
(`Unsupported IP Address …` / `Staff user was not found for this site`). This
server does not degrade along with the API: `src/api/client.ts` builds every
request's headers through `mindbodyAuth.getAuthHeaders()`, which throws
`MindbodyAuthError` instead of proceeding, so a refused token fails the call
loudly and is never retried (`tests/auth-fail-closed.test.ts`). The empty-200
behaviour is reachable only by a client that sends the API key alone.

**Implication for this repo.** Any empty result from the client domain is
unproven until the token state is confirmed. This is now defect class 4 in
"Classes of defect to watch for" below. `GET /client/clientcompleteinfo` was probed
both ways on 2026-10-27: it returns **full data with the API key alone**
(collections identical to the token-authenticated call), so it does not degrade
— but that is the exception being verified, not the assumption.

### F-3. `GET /client/clientcompleteinfo` parameter behaviour, probed end to end

**Found:** 2026-10-26/27. Read-only GET probe against site `-99`, staff
usertoken attached, ~50 calls, two clients with real wallets:
`100015484` (2 services, 1 contract, 1 membership, 1 arrival) and `008221`
(`UniqueId` 100009444; 88 services across 2024–2026 with a wide window, 4
contracts). This is the evidence behind the parameter support added to
`getClientCompleteInfoTool` and the two `clientcompleteinfo` deviations recorded as F-3 in `docs/API.md`.

**Pagination is absent — now verified, not assumed.** `Limit=1&Offset=0`,
`Offset=1` and lowercase `limit`/`offset` all return HTTP 200 with collections
untruncated and byte-identical to the baseline; there is no
`PaginationResponse` envelope in any response. The endpoint pages nothing.

**`requiredClientData`: the prose values are the real enum.**

| Value sent | HTTP | Outcome |
|---|---|---|
| `Services` | 200 | only `ClientServices` as an array; `ClientContracts`, `ClientMemberships`, `ClientArrivals` present as **JSON `null`** |
| `Contracts` / `Memberships` / `ArrivalPrograms` | 200 | same pattern for the named collection |
| `ClientServices`, `ClientContracts`, `ClientMemberships`, `ClientArrivals` | 200 | **silently ignored** — all four collections returned (the response-key spellings are the trap) |
| `Bogus` | 200 | silently ignored — all four collections |
| `Services` + `Bogus` (multi) | 200 | `Services` applies; `Bogus` dropped value-by-value |
| `RequiredClientData[]=…`, `RequiredClientData[0]=…`, repeated key | 200 | all bind and filter; Pascal and lowercase names both bind |

Two defects: unknown values are accepted with HTTP 200 and silently ignored
(no enum, no validation anywhere in the contract), and a filtered response
types its unrequested collections as `null` where the response model declares
arrays.

**The date window filters by EXPIRATION date, not purchase date.**

| Request | Services returned |
|---|---|
| no dates (client `008221`) | 7 of 88 — every returned row expires on/after today, every dropped row expires before today |
| `StartDate=2000-01-01` | 88 — full history including expired purchases |
| `startDate=2026-06-15` | 19 — purchases from 2026-01-31 (before the start date) included; minimum expiration 2026-06-21 (after it) |
| `startDate=2099-01-01` | 7 — identical to the default view; a far-future value is silently treated as omitted |
| `StartDate=2000-01-01` + `EndDate=2026-10-12` | 88 — **`EndDate` has no observable effect**; rows purchased and expiring after that date are returned |

The default window is therefore "services expiring on or after today", which
silently drops expired purchase history (81 of 88 rows for `008221`). The
spec's "Default: today's date" on *purchase* date is refuted twice over:
purchases months old are returned by default, and an expired purchase from the
same purchase date as a current one is dropped. Dates affect `ClientServices`
only; contract, membership and arrival counts never changed across any probe.
`useActivateDate=true` showed no observable effect (every probed row had
`ActiveDate == PaymentDate`), so it stays undetermined and unsent.

**`ShowActiveOnly=true` is a real filter.** Services narrow to `Current == true`
(7 → 3 on `008221`), dropping an unexpired-but-depleted row the default date
window keeps — the two filters are independent. Other collections untouched.

**Cross-regional options: functional, no observable effect on one site.**
`crossRegionalLookup=true`, `excludeInactiveSites=true` and
`clientAssociatedSitesOffset=0` all return 200 with no visible change (the
client resolves exactly 1 cross-regional site). `clientAssociatedSitesOffset=10`
returns HTTP 400: `"The ClientAssociatedSitesOffset value 10 is out of range.
1 cross-regional site(s) resolved for this client, so valid offsets are 0 to
0. If this client is expected to belong to more sites, their cross-regional
links may be incomplete."` Multi-site behaviour is not probeable without
creating cross-site data, so the tool does not send any of these.

**`ClientId` XOR `UniqueClientId` — the spec's `required: true` is wrong.** No
lookup parameter at all returns HTTP 400 `MissingRequiredFields`: `"At least
one of the following parameters must be passed: ClientId, UniqueClientId"`.
`uniqueClientId=100009444` alone returns the full wallet of the client whose
string `Id` is `008221` — decisive, because `Id ≠ UniqueId` for that client —
and a nonexistent value returns 400 `ClientNotFound` (`"Client with unique ID
999999999 does not exist."`). When both are sent and disagree, `ClientId`
wins. The spec also documents `uniqueClientId` with a description copied from
the class endpoint ("The unique ID of the client who is viewing this class
list"). The tool keeps `clientId` as its only lookup key; the alternative is
recorded here and raised in the support ticket rather than exposed, because it
adds no capability the caller cannot already reach.

**What the code does.** `getClientCompleteInfoTool` now sends `ClientId`
always; `RequiredClientData` (validated to the four verified values, so a typo
fails loudly on the client side instead of silently widening the API
response), `ShowActiveOnly: true` and `StartDate` only when requested. `?? []`
mappings absorb the `null` collections of a filtered response. Everything
else — `EndDate`, `useActivateDate`, the cross-regional trio, `Limit`/`Offset`
— stays unsent, with the evidence above recorded in
[`docs/API.md`](API.md#getclientcompleteinfo).

## E. Unverified items

| # | Item | Why it could not be verified |
|---|---|---|
| E-1 | `POST /class/substituteclassteacher` request semantics (C-11): whether `StaffId` is the incoming substitute, and the real response shape | The request has no `Test` flag, so any call would write to the sandbox. Finding is static against the spec only. |
| E-2 | `POST /client/addclient` requiring `Birthday` (D-5) and whether `Street`/`MobileNumber` are needed | `Test: true` is refused on the endpoint; a real call would create a client. Evidence is the repo's recorded live run, not this audit. |
| E-3 | `POST /sale/purchasecontract` runtime response shape (C-23) | **RESOLVED 2026-10-20.** Probed with `Test: true` + `UseAccountCredit: true` (commits nothing, so it was safe to run) and then as a real purchase. The body is flat — `ClientId, UniqueClientId, LocationId, ContractId, ClientContractId, Totals, PaymentProcessingFailures` — with no nested `ClientContract`. |
| E-4 | Whether `GET /appointment/staffappointments` can ever return `Cancelled`/`LateCancelled` rows (D-4) | Only absence was observed (6,919 rows, none cancelled; live tier saw a just-cancelled row vanish). Proving the negative needs a write. |
| E-5 | `GET /site/resources` documented filters (`locationIds`, `resourceIds`) narrowing on a real site | On `-99` they returned the full list; the sandbox may simply have every resource at every location. Not a code defect either way. |
| E-6 | `POST /appointment/addappointment` with `Test: true` | **RESOLVED 2026-11-27.** The live tier dry-ran an availability-derived slot on `-99`: Mindbody accepted it and the client's appointments were unchanged on re-read. The real booking of the same staff and time then succeeded and was read back, so a saved dry run would have shown. |
| E-7 | `POST /appointment/updateappointment` with `Execute: cancel` + `Test: true` (`cancelAppointments test: true`) | **RESOLVED 2026-11-27.** On `-99` Mindbody accepted the dry run of a Booked appointment; status, times and staff were unchanged on re-read. A later real cancel removed it from the same lookup (D-4), so a saved dry run would have shown. |

Also not probed, by design: `POST /class/substituteclassteacher` (no Test flag), and any call without `Test: true` on an endpoint that writes. `POST /appointment/addappointment` was not probed by this audit; the opt-in live tier covers it, including its `Test` behaviour (E-6).

## Classes of defect to watch for

Four classes of defect have been found here, and all four are worth
watching for:

1. **Phantom response fields.** A field that exists in neither the spec nor the
   API always renders empty. Resolve it through one of the three cached
   catalogues (`/site/locations`, `/staff/staff`, `/site/sessiontypes` — see
   `src/tools/lookups.ts`), or drop it and say so in the tool's documentation. A
   field that renders as `''` or `"Unknown"` without an explanation is a defect.
2. **Undocumented request parameters.** Unknown query parameters are **ignored
   silently** by the v6 API, so a wrong name degrades to a full-table read with
   an HTTP 200 rather than an error. One is worse than that: `SessionTypeIds` on
   `GET /site/resources` returns HTTP 500. `tests/spec-validating-client.ts`
   fails any parameter the spec does not define, which is the cheapest guard.
3. **Type lies.** A field can have the right name and the wrong type, which is
   worse than a missing field because it produces a plausible-looking wrong
   value. `Service.Priority` is the string `"High"|"Medium"|"Low"`, not a
   number; `Service.TaxIncluded` and `Product.TaxIncluded` are money amounts,
   not booleans. Check `type` in the spec, not just the property list.
4. **Silent auth degradation.** The spec marks the `authorization` header
   (`A staff user authorization token`) as optional on every endpoint, but some
   client-data reads **silently return empty collections with HTTP 200 when no
   staff usertoken is presented** — they do not answer 401/403. Verified on the
   sandbox (2026-10-26/27): `GET /client/clients` with the API key alone returns
   `{Clients: [], PaginationResponse: {TotalResults: 0}}`; the same call with a
   Bearer usertoken returns 4,465 clients. `GET /client/clientcompleteinfo`
   returns full data with the API key alone, so the degradation is
   endpoint-specific and cannot be assumed either way. That degradation is a
   property of the **raw API**, and this server refuses to trigger it: every
   request takes its headers from `mindbodyAuth.getAuthHeaders()`
   (`src/api/client.ts`), which awaits `getUserToken()` and throws
   `MindbodyAuthError` when the source credentials are unset or
   `POST /usertoken/issue` refuses. `MindbodyAuthError` is
   never retried, so no request reaches Mindbody with the API key alone.
   A missing or refused token therefore surfaces as a **failed tool call** naming
   the status and Mindbody's own message, never as an empty collection — there
   is no silent fallback and no stderr line to look for.
   `tests/auth-fail-closed.test.ts` holds that line. **Rule for any probe or investigation: acquire and present
   a staff usertoken (or confirm one was attached) before reading an empty
   collection as evidence of absence.** An empty 200 is proof of nothing until
   the token state is known.
