# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview
The Mindbody MCP Server is a comprehensive Model Context Protocol server that provides AI assistants with complete access to the Mindbody API for fitness/wellness studio management. It's built with TypeScript, Bun, and the MCP SDK.

**Core capabilities:**
- **Complete Class Management**: View, book, cancel, substitute teachers, manage waitlists
- **Client Management**: Add/update clients, track visits, memberships, balances
- **Sales & Commerce**: Process payments, sell packages, memberships, products
- **Staff Management**: View schedules, manage appointments, track availability
- **Site Operations**: Manage locations, programs, resources, session types
- **Appointments**: Book, reschedule, check in, check out, cancel, find available slots
- **Enrollments**: Manage courses, workshops, series registrations

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Standard triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

There are no ADRs and no `CONTEXT.md`, and the code has no comments: do not add either. Intent lives in the code and tests (see "No comments, no decision records" in `AGENTS.md`); Mindbody API facts live in `docs/API.md` and `docs/mindbody-spec-discrepancies.md`. See `docs/agents/domain.md`.

## Development

### Quick Start
```bash
# Install dependencies
bun install

# Run in development mode (STDIO transport)
bun run dev

# Run with SSE transport (production-like)
bun run dev:sse

# Run with Streamable HTTP transport (production-like; needs CF_ACCESS_* or MCP_ALLOW_UNAUTHENTICATED=true)
bun run dev:http

# Run tests
bun test

# Type checking and linting
bun run typecheck
bun run lint

# Build for production
bun run build
```

### Project Structure
```
src/
├── index.ts              # MCP server entry point and tool registration
├── api/                  # API client and authentication
│   ├── client.ts        # HTTP client with retry logic
│   └── auth.ts          # OAuth 2.0 token management
├── tools/               # Tool implementations (one per domain)
│   ├── classManagement.ts
│   ├── clientManagement.ts   # client barrel (profile / account / activity)
│   ├── clientProfile.ts      # getClients, addClient, updateClient
│   ├── clientAccount.ts      # memberships, contracts, balances
│   ├── clientActivity.ts     # visits, arrival
│   ├── appointmentManagement.ts
│   ├── enrollmentManagement.ts
│   ├── siteManagement.ts
│   ├── salesManagement.ts    # sales barrel (catalogue / contracts / checkout)
│   ├── salesCatalogue.ts     # getServices, getPackages, getProducts
│   ├── salesContracts.ts     # getContracts, purchaseContract
│   ├── salesCheckout.ts      # checkoutShoppingCart, getCustomPaymentMethods
│   ├── salesHistory.ts       # getSales / getSale (read-only sales history)
│   └── teacherSchedule.ts
├── cache/               # In-memory caching system
├── types/               # TypeScript type definitions
└── utils/               # Helper utilities (dates, formatting)

tests/                   # Test files and benchmarks
docs/                    # Documentation and API spec
```

### Testing
```bash
# Run all tests
bun test

# Test a specific tool manually
bun run test:tool

# Test SSE transport
bun run test:sse

# Run performance benchmarks
bun run benchmark

# Report which docs/openapi.json paths src/ calls (offline, informational)
bun run spec:coverage            # add -- --min <percent> to exit 1 below a floor

# Regenerate src/api/specPaths.ts (the client's path types) from docs/openapi.json
bun run spec:paths
```

`spec:coverage` (`scripts/spec-coverage.ts`) counts a spec path covered when a string literal in `src/` names it; the client's types make every call use one. It is not part of `bun run check`. See [docs/quality-gates.md](docs/quality-gates.md).

Local 1Password service account token (SAT) tooling lives in `scripts/op-sat.ts`, `scripts/mcp-launch.ts` (`launch:sandbox` / `launch:prod`) and `scripts/seed-platform-secrets.ts` (local admin only). Hosted production uses `start:platform` with plain injected `MINDBODY_*` variables and no `op`. See [docs/SECRETS.md](docs/SECRETS.md).

### Adding a New Tool

1. **Create the tool file** in `src/tools/yourFeature.ts`:
   ```typescript
   import { SomeResponse } from '../types/mindbody';
   
   export async function yourTool(
     param1: string,
     param2?: number
   ): Promise<SomeResponse> {
     return client.get<SomeResponse>('/your/endpoint', { params: { Param1: param1, Param2: param2 } });
   }
   ```

2. **Add types** to `src/types/mindbody.ts` for request/response shapes

3. **Register in `src/index.ts`**:
   - Import the function
   - Add to the ListToolsRequest handler
   - Add a case in CallToolRequest handler

4. **Update documentation**:
   - `README.md` with tool description
   - This file with usage examples
   - No JSDoc or other comments: names, types and tests carry intent (`AGENTS.md`, "No comments, no decision records")

5. **Update the tool list test**: add the tool's name to `EXPECTED_TOOL_NAMES` in `tests/e2e-mcp-server.test.ts`. That list is the one enforced record of which tools exist, so it is the only place a tool count belongs. Never write a tool count in prose (README, this file, AGENTS.md): it goes stale. Always update the list when you add, rename or remove a tool.

See `CONTRIBUTING.md` for detailed style guidelines and PR process.

## Architecture

### Layers

**MCP Server (`src/index.ts`)** → Handles protocol, routes tool requests  
**Tools Layer (`src/tools/`)** → Business logic for each domain  
**API Client (`src/api/client.ts`)** → HTTP requests with automatic retry for GET requests; a POST is replayed only once, and only after a 401, because a 401 means nothing was applied  
**Auth (`src/api/auth.ts`)** → OAuth 2.0 token refresh  
**Cache (`src/cache/`)** → TTL-based in-memory caching  
**Types (`src/types/`)** → TypeScript definitions  

### Key Design Decisions

- **Bun runtime**: 4x faster cold starts than Node.js, native TS support
- **Modular tools**: One file per domain, ~200 line limit
- **Smart caching**: 60 min for static data, 5 min for dynamic
- **Type safety**: TypeScript with `strict` and `strictNullChecks` off (`tsconfig.json`); discriminated unions on literal fields still narrow and still reject a missing required field, so impossible states are made unrepresentable that way
- **Error handling**: Automatic retry with exponential backoff for GET requests, user-friendly messages

### Performance Features

- **Automatic retry**: Exponential backoff on 5xx errors and lost responses for GET, HEAD and OPTIONS only. Any request, POST included, is replayed once after its first 401 with a fresh token, because a 401 means nothing was applied; a POST that fails with a 5xx or loses its response fails loudly. One policy (`nextStep` in `src/api/retryPolicy.ts`) decides both, so a GET is sent at most 5 times
- **Token refresh**: OAuth tokens refresh before expiry
- **Connection pooling**: Axios handles reuse
- **Rate limit awareness**: Respects Mindbody's 2000 req/hour limit
- **Multi-level caching**: Teacher ID → class data → HTTP responses

## Available Tools

### 📅 Class Management

#### `getClasses`
Get all classes with comprehensive filtering options.

**Parameters:**
- `startDate` (optional): Start date in YYYY-MM-DD format
- `endDate` (optional): End date in YYYY-MM-DD format
- `locationIds` (optional): Array of location IDs
- `classDescriptionIds` (optional): Array of class type IDs
- `staffIds` (optional): Array of instructor IDs

**Returns:** List of classes with availability, instructor, location, and booking status

#### `getClassDescriptions`
Get all class types offered (Vinyasa, Hatha, Hot Yoga, etc.).

**Returns:** Complete list of class types with descriptions and prerequisites

#### `getClassSchedules`
Get recurring class schedules/templates.

**Parameters:**
- `locationIds` (optional): Filter by locations
- `sessionTypeIds` (optional): Filter by session type. There is no class-description filter on this endpoint.
- `staffIds` (optional): Filter by instructors
- `programIds` (optional): Filter by programs

A legacy `classDescriptionIds` argument is ignored: the endpoint has no
class-description filter, so its values were never a valid filter here. Send
`sessionTypeIds` instead.

#### `addClientToClass`
Book a client into a class.

**Parameters:**
- `clientId` (required): Client ID
- `classId` (required): Class ID to book
- `requirePayment` (optional): Require payment (default true)
- `waitlist` (optional): Add to waitlist if full
- `test` (optional, default false): Dry run, sent as `Test: true`. Mindbody validates the booking and saves no visit; the result has `dryRun: true` and no `visitId`, and the class cache is not cleared. Observed on `-99` (2026-11-17)

#### `removeClientFromClass`
Cancel a client's class booking.

**Parameters:**
- `clientId` (required): Client ID
- `classId` (required): Class ID
- `lateCancel` (optional): Mark as late cancellation. Refused unless a late-cancel window applies (see "Late-cancel windows" under Configuration), and then only for a class starting within that many hours. The class and the client's booked seat are checked first, as for any cancel (see Guards); the seat's pricing option is read for a `serviceId` rule
- `sendEmail` (optional): Email the client about the cancellation (default false), sent as `SendEmail`. Not a dry run: `true` can email a real client. A refused cancel sends nothing, so no email

**Guards** (every cancel, late or normal; all before the POST, each refusing with `success: false` and no write):
- The site timezone resolves.
- The class is found as an upcoming class: `GET /class/classes` by `ClassIds`, from now through two years ahead. Not found, returned twice, or started (site zone) is refused.
- The client holds exactly one visit for that class: `GET /client/clientschedule` for the class's day, waitlist entries included. None (or only another client's) is "not found for this client"; two is refused as ambiguous.
- The visit's seat state (`seatState` in `src/tools/seatState.ts`) is `booked`. A waitlist entry is refused with a pointer to waitlist removal; a signed-in or already late-cancelled visit is refused.

Any failed lookup refuses. So every cancel costs two GETs plus the cached site lookup. A late cancel then applies its late-cancel window (see Configuration). The POST body is unchanged: `ClientId`, `ClassId`, `LateCancel` (true or false), `SendEmail`.

#### `getWaitlistEntries`
View waitlist entries for classes. At least one filter is required; with none, the call is refused before any request (the endpoint answers 400 `MissingRequiredFields`, C-10). Entries carry no queue position (C-9).

**Parameters:**
- `classScheduleIds` (optional): Class schedule IDs
- `classIds` (optional): Specific class IDs
- `clientIds` (optional): Filter by clients

#### `substituteClassTeacher`
Substitute an instructor for a class.

**Parameters:**
- `classId` (required): Class ID
- `substituteTeacherId` (required): The incoming instructor's staff ID, sent as `StaffId`. The original teacher is implied by the class, so it is not a parameter (C-11). Unverified against the sandbox: the endpoint has no `Test` flag (E-1)

#### `getClassVisits`
Get client visits and attendance for one class, including sign-in status and late cancellations. A `Visit` carries no client name, email or phone, so each row returns `clientId` and `clientUniqueId` instead (C-13); `locationName` comes from the cached location catalogue and is `undefined` when it does not hold the id.

**Parameters:**
- `classId` (required): Class ID
- `lastModifiedDate` (optional): Only visits modified after this date (YYYY-MM-DD)

### 👥 Client Management

#### `getClients`
Search and retrieve client information.

**Parameters:**
- `searchText` (optional): Search by name/email/phone
- `clientIds` (optional): Specific client IDs, any number. Mindbody refuses more than 20 per request, so the server sends them in batches of 20 (`MAX_CLIENT_IDS_PER_REQUEST`), one after another, and merges the results de-duplicated by ID; `totalClients` is the merged count. If any batch fails, the call fails.
- `lastModifiedDate` (optional): Recently modified clients
- `isProspect` (optional): Filter prospects

**Returns:** Client details including contact info, emergency contacts, membership status

#### `addClient`
Register a new client.

**Parameters:**
- `firstName` (required): First name
- `lastName` (required): Last name
- `email` (optional): Email address
- `mobilePhone` (optional): Mobile phone
- `birthDate` (optional): Birth date
- Plus address, emergency contact, and preference fields

#### `updateClient`
Update existing client information.

**Parameters:**
- `clientId` (required): Client ID
- `updates` (required): Object with fields to update

#### `getClientVisits`
Get client's attendance history.

**Parameters:**
- `clientId` (required): Client ID
- `startDate` (optional): Start date
- `endDate` (optional): End date

Default window: the last 30 days through today in the site's zone.

**Returns:** Visit history with attendance stats, no-shows, late cancels. A visit carries ids only (C-15), so `location` and `instructor` come from the cached location and staff catalogues and are `undefined` when the catalogue does not hold the id; `locationId` and `staffId` are always on the row. The `byLocation` and `byInstructor` roll-ups count signed-in visits under the resolved name, else the raw id, and skip a visit with neither.

#### `getClientSchedule`
A client's bookings in a window, one flat row per booking, for working out which booking to cancel. Read-only. Reads `GET /client/clientschedule` (every page, `IncludeWaitlistEntries: true`). When some rows have a `ClassId`, it also reads `GET /class/classes` for those classes, to learn their program. It does not decide whether a cancellation would be late: that is the cancel path's job. This tool reports timestamps only.

**Parameters:**
- `clientId` (required): Client ID
- `startDate`, `endDate` (optional): YYYY-MM-DD, sent unchanged. Default: today through 30 days ahead in the site's zone (`DEFAULT_CLIENT_SCHEDULE_WINDOW_DAYS`)

`productId` (the visit's pricing option) and `sessionTypeId` (from the class) are also returned; late-cancel rules match on them.

**`kind`**, checked in this order:
1. `waitlist`: `WaitlistInfo.WaitlistId` is set. Not a seat; `waitlistEntryId` is the entry
2. `appointment`: `AppointmentId > 0`. Cancel with `cancelAppointments`
3. `enrollment`: the class's program has `ScheduleType: Enrollment`. Cancel with `cancelEnrollmentVisits` (`visitId`)
4. `class`: any other class visit, including a class `/class/classes` did not return. Cancel with `removeClientFromClass` (`classId`)

**Returns:** `{ bookings: [{ kind, visitId, classId, classScheduleId, appointmentId, appointmentStatus, startDateTime, endDateTime, name, staffId, staffName, locationId, locationName, serviceId, serviceName, programId, programName, state, signedIn, lateCancelled, missed, isWaitlisted, waitlistEntryId }], totalBookings }`, sorted by start. `state` is the seat state (`waitlisted`, `late-cancelled`, `signed-in` or `booked`, in that precedence) on class, enrollment and waitlist rows, and `undefined` on appointments, which keep `appointmentStatus`. `classId` is `undefined` on appointments and `appointmentId` on class rows. Staff and location names come from the cached catalogues, and a name is `undefined` when the catalogue does not hold the id. `programId`/`programName`/`classScheduleId` are `undefined` on appointments. The exported function is `getClientScheduleTool(clientId, startDate?, endDate?, client?, cache?)` in `src/tools/clientSchedule.ts`.

#### `getClientMemberships`
View client's active memberships.

**Parameters:**
- `clientId` (required): Client ID
- `locationId` (optional): Filter by location

#### `addClientArrival`
Check in a client at the studio.

**Parameters:**
- `clientId` (required): Client ID
- `locationId` (required): Location ID

#### `getClientAccountBalances`
Get client's account and credit balances.

**Parameters:**
- `clientId` (required): Client ID

#### `getClientContracts`
View client's contracts and auto-renewing memberships.

**Parameters:**
- `clientId` (required): Client ID

#### `getClientFormulaNotes`
Read a client's formula notes (`GET /client/clientformulanotes`, every page fetched). Read-only: adding and deleting notes are not exposed. There is no site-wide listing; each call is scoped to a client, an appointment, or both.

**Parameters** (at least one is required; with neither, the call is refused before any request):
- `clientId` (optional): Client ID
- `appointmentId` (optional): Only notes tied to this appointment

**Returns:** `{ formulaNotes: [{ id, clientId, appointmentId, entryDate, note, siteId, siteName, staffName }], totalFormulaNotes }`. Notes are cross-regional, so a note's `clientId` is the client's ID at the site the note came from and can differ from the requested one. `staffName` is set only for notes tied to an appointment.

#### `getClientPurchases`
A client's purchase history with prices (`GET /client/clientpurchases`, every page fetched, list key `Purchases`). Read-only. Use it to value what a client bought, to check for an existing sale before a `checkoutShoppingCart` (a one-day window), or to read a sale back afterwards by `saleId`, including a web-app sale at an overridden price (it reads back as plain `price`/`unitPrice`; there is no override flag).

**Parameters:**
- `clientId` (required): Client ID
- `startDate`, `endDate` (optional): YYYY-MM-DD, site-local, sent as `StartDate` `T00:00:00` and `EndDate` `T23:59:59`. Both are always sent, because the endpoint's own defaults (`now` through end of today) return almost nothing. Default: 365 days back through today in the site's zone.
- `saleId` (optional): Only the record for this sale

**Returns:** `{ purchases: [{ description, price, amountPaid, discount, tax, returned, quantity, accountPayment, sale: { id, saleDateTime, locationId, purchasedItems: [{ id, isService, description, unitPrice, quantity, totalAmount, returned, contractId, expDate, activeDate }], payments: [{ id, amount, method, type, transactionId }] } }], totalPurchases }`. An `AccountPayment: true` record (a payment onto the account) is kept and reported as `accountPayment: true`. `saleDateTime` is site-local: Mindbody sends the site's date with a UTC time of day, so the time is converted and the date kept; the call fails if the site zone cannot be resolved (D-11). Do not convert it again. No per-session value is computed.

#### `getClientCompleteInfo`
A client's whole wallet in one call (`GET /client/clientcompleteinfo`): the client record with `AccountBalance`, purchased services, contracts, memberships and arrival programs. Use it instead of four separate reads.

By default only services **expiring on or after today** are returned (observed API behaviour; the spec claims a purchase-date window). Pass `startDate: "2000-01-01"` to include expired purchase history.

**Parameters:**
- `clientId` (required): Client ID
- `requiredClientData` (optional): array of `Services`, `Contracts`, `Memberships`, `ArrivalPrograms` — collections to return; omit for all four. Other values are rejected, because the API ignores them silently and returns every collection
- `showActiveOnly` (optional): `true` keeps only services that can pay now (`current: true`)
- `startDate` (optional): include services expiring on or after this ISO date

**Returns:** `{ client: { id, firstName, lastName, accountBalance }, services, contracts, memberships, arrivals }`. `arrivals[].locations` carries `{ id, name }`, where `name` is `undefined` if the location catalogue does not hold the id. See [`docs/API.md`](docs/API.md#getclientcompleteinfo) for the fields, the parameters the tool does not send and the probe evidence behind each choice.

### 💰 Sales & Commerce

#### `getServices`
Get available services (class packages, memberships).

**Parameters:**
- `programIds` (optional): Filter by programs
- `sessionTypeIds` (optional): Filter by session types
- `locationId` (optional): Filter by location
- `classId` (optional): Services for specific class

**Returns:** `{ services: [{ id, name, price, onlinePrice, taxIncludedAmount, taxRate, programId, count, expirationUnit, expirationLength, membershipId, priority }], totalServices }`. `taxIncludedAmount` is the amount of tax already in `price` (the spec's `TaxIncluded` is a number, not a flag). `priority` is the string `High`, `Medium` or `Low`. A service has no session type or prerequisite of its own (C-19).

#### `getPackages`
Get class package options.

**Parameters:**
- `locationId` (optional): Filter by location
- `packageIds` (optional): Specific packages
- `sellOnline` (optional): Only packages that can be sold online

**Returns:** `{ packages: [{ id, name, discountPercentage, sellOnline, classCount, price, services, products }], totalPackages }`. A `Package` has no price or count of its own (C-20), so `classCount` and `price` are sums over its `services[]`, `price` before `discountPercentage`; both are `undefined` when it has no services. There is no package-level online price: each service carries its own `onlinePrice`. `GET /sale/services` is the authoritative per-service price.

#### `getProducts`
Get retail products (mats, blocks, apparel).

**Parameters:**
- `productIds` (optional): Specific products
- `searchText` (optional): Search products
- `categoryIds` (optional): Filter by category
- `sellOnline` (optional): Online products only

**Returns:** `{ products: [{ id, name, price, onlinePrice, description, longDescription, categoryId, subCategoryId, color, size, taxIncludedAmount, taxRate }], totalProducts }`. `description` is `ShortDescription`. The API returns category ids, not names (C-21); resolve a name with `GET /sale/categories`. `taxIncludedAmount` is the tax already in `price`.

#### `getContracts`
Get membership contract types.

**Parameters:**
- `contractIds` (optional): Specific contracts
- `soldOnline` (optional): Online contracts only
- `locationId` (optional): Filter by location

#### `checkoutShoppingCart`
Process a complete purchase transaction.

**Parameters:**
- `clientId` (required): Client ID
- `items` (required): Cart items, each `{ item: { type, metadata }, quantity, appointmentIds?, discountAmount?, appointmentBookingRequests? }`
  - `item.type`: `Service`, `Product`, `Package` or `Tip`.
  - `item.metadata`: `{ id }` for `Service` (pricing option ID), `Product` and `Package`; `{ amount }` for `Tip`. Only that key is sent. Any other key, such as `price` or `name`, is dropped without error.
  - `discountAmount` (optional, per item): Amount taken off the item, sent as `DiscountAmount`. Must be a non-negative number, or the whole checkout is refused before anything is sent. Omitted, no `DiscountAmount` is sent. Mindbody ignores it for packages. The discount shows in the result's `shoppingCart.discountTotal` and `grandTotal` only; a line's `discountAmount` is as Mindbody reports it (0 on the sandbox) and its `total` is `price × quantity` before discount.
  - `appointmentBookingRequests` (optional, per item, pricing option items only): New appointments to book and pay for with this item, sent as `AppointmentBookingRequests`. Each entry has `staffId`, `locationId`, `sessionTypeId`, `startDateTime` (site-local `yyyy-mm-ddThh:mm:ss`) and optional `notes`. `notes` is sent as `Notes` but **Mindbody ignores it**: the spec does not define it for this object, and the sandbox books the appointment with no notes. Use `updateAppointment` to add notes. No ownership guard applies: these create appointments.
  - `appointmentIds` (optional, per item): Existing appointment IDs this item pays for. Checkout reconciles them, linking the sale to the booked appointment. The response lists the reconciled IDs on each cart item as `appointments`. Every ID is verified to belong to `clientId` (same lookup as `cancelAppointments`) before anything is sent; if any fails, or the lookup cannot run, the whole checkout is refused and nothing is charged.
- `payments` (required): Payment methods, each `{ type, metadata: { amount, ... } }`. `type` is `Cash`, `Check`, `CreditCard`, `Comp`, `Custom` or `StoredCard`.
  - `Custom`: `metadata` is `{ amount, id }`, where `id` comes from `getCustomPaymentMethods`. A `Custom` payment without a positive integer `id` refuses the whole checkout before anything is sent.
  - `Cash`/`Check`: optional `notes`. `StoredCard`: `lastFour`.
- `inStore` (optional): In-store purchase
- `promotionCode` (optional): Discount code
- `sendEmail` (optional): Send receipt (default true)
- `locationId` (optional): Location ID
- `test` (optional, default false): Dry run, sent as `Test: true`. Mindbody validates the cart and returns its totals but records no sale; omitted or false, `Test` is never sent. Every guard above still runs and refuses before any request. Mindbody does **not** check payments in test mode (sandbox: Cash 107 against a total of 100 passed), so the tool compares the sum of `payments[].metadata.amount` with `GrandTotal` in whole cents and returns `success: false` with both figures on a mismatch. The result carries `dryRun: true` and never the response's `SaleId`, which names no recorded sale in test mode.

**No per-sale price override.** Each item sells at its catalogue price. The Mindbody REST API has no field that sets a different price for one sale (22 candidate keys were ignored on the sandbox), and `discountAmount` can only lower a price. Record a sale that needs another price, including any 0-priced, hourly-billed option, in the Mindbody web app; a client purchases read can then confirm it. Evidence: [`docs/API.md`](docs/API.md#no-per-sale-price-override).

#### `getCustomPaymentMethods`
List the site's custom payment methods (`GET /sale/custompaymentmethods`). Takes no parameters; every page is fetched.

**Returns:** `{ paymentMethods: [{ id, name }], totalPaymentMethods }`. The back office shows only names; a `Custom` checkout payment needs the `id`. The `-99` sandbox reports `TotalResults: 0` alongside its rows (2026-10-28), so this tool ignores the reported total and counts the rows.

#### `getSales`
Read-only sales history (`GET /sale/sales`, every page fetched, list key `Sales`). Answers "which staff sold retail products": `SalesRepId` is the rep Mindbody credits at checkout.

**Parameters** (all optional):
- `startDate`, `endDate`: YYYY-MM-DD, site-local. Default: the 1st of the current month through today in the site's zone. Sent as `StartSaleDateTime` `T00:00:00` and `EndSaleDateTime` `T23:59:59`.
- `productsOnly`: keep only retail items (`IsService: false`) and drop sales left with no items
- `salesRepIds`, `clientIds`: filters applied client-side (the endpoint has none)
- `matchAppointments` (default false): also read `GET /appointment/staffappointments` for the same range and credit each product sale to the staff on every appointment the same client had on the same site-local day

**Returns:** `{ startDate, endDate, sales: [{ id, saleDateTime, salesRepId, clientId, locationId, items: [{ id, description, isService, categoryId, unitPrice, quantity, totalAmount, returned }], payments: [{ id, amount, method, type }] }], totalSales, bySalesRep: [{ salesRepId, staffName, saleCount, productItemCount, productTotal }] }`. With `matchAppointments`, also `byAppointmentStaff` (same shape, keyed `staffId`), `unmatchedProductSales` and `appointmentMatchNote`. Tip lines (a non-service item described `Tip`; v6 has no tip flag, and `CategoryId` is site-specific, so the description is the only test) are dropped from `items` and every summary, and a sale that was only a tip is dropped. Gift cards stay. Summaries count product lines only and skip returned lines; `saleCount` counts every sale for the rep. `saleDateTime` is site-local: Mindbody sends the site's date with a UTC time of day and a `Z`, so the time is converted and the date kept, and the call fails if the site zone cannot be resolved. Do not convert it again. The API's date filter matches the sale date only (`docs/mindbody-spec-discrepancies.md` D-11). The endpoint's `TotalResults` counts sale-payment pairs, not sales (D-12), so it is ignored: paging ends on the first short page and `totalSales` counts the sales returned. Staff names come from one cached `GET /staff/staff`. The appointment match is a correlation, not a record: a client seen by two staff that day credits both.

#### `getSale`
Read exactly one sale by id (`GET /sale/sales`, every page fetched, list key `Sales`). The parameters are required and always sent together:

- `saleId`: the sale ID
- `date`: the sale's site-local day (YYYY-MM-DD; a real calendar day, not a date-time)

**Why the day is required.** `SaleId` is a documented filter and is honoured, but without `StartSaleDateTime`/`EndSaleDateTime` the API searches only a recent window: a real sale from weeks earlier comes back as an empty `{Sales: [], TotalResults: 0}` with HTTP 200, while the same id with the day's `T00:00:00`–`T23:59:59` bounds returns it (`docs/mindbody-spec-discrepancies.md` D-15). The tool therefore always sends `SaleId` with those bounds, filters the rows to the exact id, and throws a not-found error naming the id and day when the pair matches nothing. It also refuses an ambiguous response carrying that id twice.

**Returns:** `{ sale: { id, saleDateTime, salesRepId, clientId, locationId, purchasedItems, payments } }`. `purchasedItems` and `payments` are the API's arrays unchanged, including tip and returned lines (unlike `getSales`, which drops tips and summarises). `saleDateTime` is site-local: Mindbody sends the site's date with a UTC time of day and a `Z`, so the time is converted and the date kept (D-11); do not convert it again.

The same helper is callable from a script: `op run --env-file ~/.config/mindbody/sandbox.env -- bun run scripts/get-sale.ts <saleId> <YYYY-MM-DD>`. The script has no sandbox site guard, so use the sandbox references by default and the prod references only for a deliberate read-only production lookup.

#### `purchaseContract`
Purchase a membership/contract.

**Parameters:**
- `clientId` (required): Client ID
- `contractId` (required): Contract type ID
- `startDate` (required): Start date
- `firstPaymentOccurs` (optional): Payment timing
- `promotionCode` (optional): Discount code
- `locationId` (optional): Location ID
- `useAccountCredit` (optional): Bill the client's account balance. **The only way to make this tool succeed.** The API refuses the request unless one of CreditCardInfo, StoredCardInfo, UseDirectDebit or UseAccountCredit is present, and this server deliberately exposes only the last — it takes no card or bank details. The flag is accepted against a zero balance, so the contract commits and the charge is left on the client account.

Returns `clientContractId` (the id of the ClientContract that was created), `contractId`, `locationId` and `totals`. It commits for real: v6's `Test` dry-run flag is not exposed. See [`tests/live/README.md`](tests/live/README.md) for what that leaves behind.

### 🏢 Site & Location Management

#### `getSites`
Get business/site information for the site this server operates on.

**Parameters:**
- `siteId` (optional): Explicit site ID to query. Overrides the configured default `MINDBODY_SITE_ID`, except in a sandbox launch (see below).

**Returns:** `{ site }` with details, payment settings, branding and IANA timezone, or `{ error, availableSites }` and no `site`.

**Multi-site policy.** The lookup sends `SiteIds` for the chosen site, and the result must resolve to exactly one site. When the API key reaches more than one site and neither a default (`MINDBODY_SITE_ID`) nor an explicit `siteId` picks one, no site data is returned; `availableSites` lists the reachable IDs and names so the operator can choose. The server never falls back to the first site returned. The site timezone used for date handling follows the same selection.

**Sandbox launches.** `dev:sandbox`, the sandbox sidecar profile and `launch:sandbox` set `MINDBODY_RESTRICT_TO_CONFIGURED_SITE=true`. An explicit `siteId` other than the pinned `-99` is then refused before any request, so a multi-site API key cannot read another site's record.

#### `getLocations`
Get all studio locations.

**Returns:** Locations with addresses, hours, amenities, coordinates

#### `getPrograms`
Get programs offered (Yoga, Pilates, Barre, etc.).

**Parameters:**
- `scheduleType` (optional): Filter by type (Class/Enrollment/Appointment)
- `onlineOnly` (optional): Online programs only

#### `getResources`
Get resources (rooms, equipment).

**Parameters:**
- `sessionTypeIds` (optional): Filter by session type
- `locationId` (optional): Filter by location
- `startDateTime` (optional): Available from
- `endDateTime` (optional): Available until

#### `getSessionTypes`
Get session types (class formats, appointment types).

**Parameters:**
- `programIds` (optional): Filter by programs
- `onlineOnly` (optional): Online sessions only

#### `getStaff`
Get all staff members.

**Parameters:**
- `staffIds` (optional): Specific staff IDs
- `filters` (optional): Apply filters
- `sessionTypeIds` (optional): Staff for session types
- `locationIds` (optional): Staff at locations

#### `getSignedInStaff`
Report the staff identity behind the current Mindbody credential. Takes no parameters.

It reads the signed-in login's email from `/connect/userinfo` with the current bearer token (the source login with the shared credential, the caller's stored token with `oauth`), then reads `GET /staff/staff` (cached 60 minutes) and matches rows by `Email`, case-insensitively after trimming. In shared mode, Mindbody accepting a v6 `/usertoken/issue` token at `/connect/userinfo` is unverified (only OAuth access tokens were measured); the hosted rollout (#170) checks it.

**Returns:** `{ staffId, firstName, lastName, displayName, email, siteId, userType, matchCount: 1 }` when exactly one row matches; `userType` is omitted when the bearer token is not a decodable JWT. With zero or several matches it returns `{ siteId, userType, matchCount, reason }` and no ID, never a guess. It never returns another staff member's email or name.

#### `getTeacherSchedule`
Get a teacher's complete schedule.

**Parameters:**
- `teacherName` (required): Teacher's name
- `startDate` (optional): Start date
- `endDate` (optional): End date

**Returns:** Detailed schedule with classes, locations, and availability

#### `getActivationCode`
Get the site activation code. Takes no parameters.

### 📆 Appointments

#### `getStaffAppointments`
View appointments. Every filter is optional. With no dates, it covers today through seven days out.

**Parameters:**
- `staffIds` (optional): Staff member IDs
- `locationIds` (optional): Filter by location
- `startDate` (optional): Start date (YYYY-MM-DD), default today
- `endDate` (optional): End date (YYYY-MM-DD), default seven days from today
- `appointmentIds` (optional): Specific appointment IDs
- `clientId` (optional): A single client ID (not a list)

#### `addAppointment`
Book a new appointment.

**Parameters:**
- `clientId` (required): Client ID
- `staffId` (required): Staff member ID
- `locationId` (required): Location ID
- `sessionTypeId` (required): Service type ID
- `startDateTime` (required): Start time (ISO format)
- `notes` (optional): Appointment notes
- `test` (optional, default false): Dry run, sent as `Test: true`. Mindbody validates the booking and saves no appointment; the result has `dryRun: true` and no `appointment`. Refused with `sendEmail` or `applyPayment`. Observed on `-99` (2026-11-27, E-6)

#### `updateAppointment`
Update an existing appointment: reschedule, change staff, session type or notes, or apply a status action. Rescheduling is an update with a new `startDateTime`. This tool does not cancel; use `cancelAppointments`.

**Parameters:**
- `clientId` (required): Client ID who owns the appointment. Ownership is verified before anything is written.
- `appointmentId` (required): Appointment ID
- `startDateTime` (optional): New start date/time (reschedule)
- `endDateTime` (optional): New end date/time
- `staffId` (optional): Change staff
- `sessionTypeId` (optional): Change the session type (service), sent as `SessionTypeId`. A positive integer; anything else is refused before any request. Allowed on `Booked`, `Confirmed`, `Requested` and `Arrived` appointments (the usual case: a wrong service corrected before checkout). Mindbody may reset the end time to the new type's duration; the result returns `startDateTime`, `endDateTime` and `sessionTypeId` from the response. A Mindbody error, such as staff not set up for the new type, is returned unchanged as `success: false`.
- `resourceIds` (optional): Resource IDs
- `notes` (optional): Update notes
- `execute` (optional): Status action: `confirm`, `unconfirm`, `arrive`, `unarrive` or `complete`. `cancel` and `latecancel` are refused with no API call.
- `executePayment` (optional): Deprecated and ignored (not part of the Mindbody API)
- `sendEmail` (optional): Send email
- `applyPayment` (optional): Apply a current applicable client service from that client's account
- `test` (optional, default false): Dry run, sent as `Test: true`. Every guard below still runs, so a dry run is refused wherever a real call would be, with no POST. A successful dry run returns `dryRun: true`, no `appointment`, and a message saying nothing was saved. A non-boolean is refused before any request. Verified on `-99` (2026-11-16): a dry run of a notes change left the notes unchanged on re-read.

**Guards.** All are checked before any write, and none can be skipped by omitting an argument:
- `clientId` must be a non-empty string and `appointmentId` a positive integer.
- Ownership: the appointment must belong to `clientId`, checked with the same `GET /appointment/staffappointments` lookup `cancelAppointments` uses. Someone else's appointment, or one outside the lookup window (a year back through two years ahead, so a finished appointment can still be annotated), is reported as "not found for this client".
- Status: one table decides every status × action pair ("Appointment status table" in `docs/API.md`, code `src/tools/appointmentStatus.ts`). A `Cancelled`, `LateCancelled` or `None` appointment, or one with a status outside the spec's enum, accepts no update at all. A `Completed` or `NoShow` one accepts no status action (`confirm`/`unconfirm` included), no `applyPayment`, no reschedule and no `sessionTypeId` change (it has been checked out, so a new service would desync the sale) — but notes, staff and resources are still fine, because staff do annotate a finished appointment. `Booked`, `Confirmed`, `Requested` and `Arrived` accept every update.
- Timing: `execute: complete` needs the appointment to have started, compared in the site's timezone. `arrive`/`unarrive` are deliberately *not* time-gated: arrival is recorded against a booked appointment, including one booked for a later day. If the site timezone cannot be resolved, nothing is looked up or written.
- `applyPayment` is refused in the same call as a reschedule. It applies a service chosen against the appointment's current time, so move first, pay second; no MCP path reverses a sale. A `sessionTypeId` change is not a reschedule, so it may be combined with `applyPayment`.

**Returns:** `{ success, appointment?, rejected: [{ id, reason }], message }`

#### `cancelAppointments`
Cancel future appointments for one client. This is the only cancel path in the server.

**Parameters:**
- `clientId` (required): Client ID who owns every appointment
- `appointmentIds` (required): 1 to 3 appointment IDs, no duplicates
- `lateCancel` (optional): Record as late cancellations (default false). Refused unless a late-cancel window applies (see "Late-cancel windows" under Configuration), and then only for an appointment starting within that many hours (the v6 spec does not expose the site's window). Appointment rules key on `programId`/`sessionTypeId`: an appointment has no pricing-option id, so a `serviceId` rule ahead of the match refuses
- `sendEmail` (optional): Email the client about the cancellation (default false)
- `test` (optional, default false): Dry run, sent as `Test: true` with `Execute: cancel`. Every guard still runs; nothing is saved and the result has `dryRun: true` with an empty `cancelled` list. Refused with `lateCancel` or `sendEmail`. Observed on `-99` (2026-11-27, E-7)

**Guards.** All are checked before any cancellation is sent:
- One client per call.
- 1 to 3 IDs (`MAX_CANCELLATIONS_PER_REQUEST`), no duplicates.
- Each appointment must belong to `clientId`. Ownership is checked with `GET /appointment/staffappointments` filtered by `ClientId`. An appointment that belongs to someone else, or falls outside the lookup window (today through two years out), is reported as "not found for this client".
- Each appointment must start in the future, compared in the site's timezone (see "Dates and timezones" under Configuration). If that zone cannot be resolved, nothing is written.
- Each appointment's status must allow `cancel` in the status table: only `Booked`, `Confirmed` and `Requested` do. `Cancelled`, `LateCancelled`, `Completed`, `NoShow`, `Arrived`, `None` and unknown statuses are refused. `Arrived` is refused by decision: see "Arrived appointments" in `docs/API.md`.

All-or-nothing: if any ID fails a guard, nothing is cancelled and `rejected` gives the reason for each failing ID. If the verification lookup itself fails, nothing is cancelled. Once the guards pass, cancellations are sent one at a time via `POST /appointment/updateappointment` with `Execute: cancel` (or `latecancel`). If one of those writes fails, the cancellations already made stand: they are listed in `cancelled`, and the failing ID appears in `rejected`.

**Returns:** `{ success, dryRun?, cancelled: [{ id, status, startDateTime }], rejected: [{ id, reason }], message }`

#### `cancelClientBooking`
Cancel one booking for one client and choose late or normal. A resolver: it finds the booking and decides, then hands the write to `cancelAppointments`, `cancelEnrollmentVisits` or `removeClientFromClass`, so every guard of those tools still applies. It never calls a write endpoint itself. Code: `cancelClientBookingTool(request, client?, cache?)` in `src/tools/cancelBooking.ts`.

**Parameters:**
- `clientId` (required)
- Exactly one locator: `classId`, `appointmentId`, `visitId`, or `startDateTime` (site-local `YYYY-MM-DDTHH:MM[:SS]`, optionally narrowed by `classScheduleId`)
- `lateCancel` (optional): omitted, the resolver decides; `true` is refused outside the window or when no window applies (before any read when nothing is configured); `false` forces a normal cancel
- `sendEmail` (optional, default false). Passed to whichever tool does the write
- `observeBalance` (optional, default false): read the paying service's `Remaining` and the client's `AccountBalance` before and after the write, and return `impact`

**Resolution.** Reads `getClientSchedule` over the locator's day for `startDateTime`, otherwise today through 30 days (a booking further out is not found). Matched rows whose seat `state` is waitlisted, late-cancelled or signed in, rows already started, or appointments whose status refuses `cancel` in the status table (anything but `Booked`, `Confirmed` or `Requested`, checked before any further read) are not cancellable. Exactly one cancellable match proceeds. None, or more than one, is refused with `candidates` and no write; the message names why each matched row was not cancellable. Routing: `appointment` → `cancelAppointments`, `enrollment` → `cancelEnrollmentVisits` (`visitId`), `class` → `removeClientFromClass` (`classId`), `waitlist` refused.

**Decision.** The booking's window is the first matching `MINDBODY_LATE_CANCEL_WINDOW_RULES` entry, else `MINDBODY_LATE_CANCEL_WINDOW_HOURS` (see "Late-cancel windows" under Configuration); an appointment's program and session type cost one `GET /appointment/staffappointments`, only when rules are set. With `lateCancel` omitted: late when the start is within that window of now (site zone), normal otherwise, and normal when no window applies. Refused, with no write, when a rule cannot be decided or the rules are invalid (for `true` and omitted alike).

**Failures.** The POST is never retried. If it fails, the schedule is re-read once: `outcome: 'cancelled'` when the booking is gone or released, `still-booked` when it is still there, `unknown` when the re-read fails. The re-read is returned as `reconcile`.

**Returns:** `{ success, outcome: 'cancelled'|'still-booked'|'unknown'|'refused', mode?: 'late'|'normal', booking?, candidates?, decision?: { mode, requested, windowHours, windowSource, hoursUntilStart, reason }, receipt?: { tool, endpoint, request, response, error, sentAt, toolResult }, reconcile?: { readAt, booking, error }, impact?, message }`. `receipt.request` is the exact POST body (including `LateCancel`, and `Execute` for appointments); it is `undefined` when the delegate refused before writing. See `docs/API.md` for the field reference.

**Observed forfeit.** With `observeBalance: true`, `impact` is `{ observed, reason?, serviceId, serviceName, remainingBefore, remainingAfter, consumed, accountBalanceBefore, accountBalanceAfter, accountBalanceDelta, readAtBefore, readAtAfter, caveats }`. The paying service is the visit's `ServiceId`, or the appointment's `ClientServiceId` (one `GET /appointment/staffappointments`); `Remaining` and `AccountBalance` come from one `GET /client/clientcompleteinfo` before and one after, so it adds two GETs (three for an appointment). `consumed` is before minus after. It is never a fee: the API has no fee ledger, so `caveats` always says a fee may be posted outside the read window. `observed` is false, with `reason`, when there is no service id, the service is not found, it has no `Remaining` (unlimited), or a read fails; a failed read never fails the cancel. Code: `src/tools/cancelImpact.ts`.

#### `getBookableItems`
Find availability windows in which a session could be booked — **windows, not slots**. Each row spans a range (typically 120–750 minutes), so a start must still be validated against `getActiveSessionTimes` before it can be booked.

**Naming:** "bookable items" is only the endpoint and tool name. No response field is called `BookableItems`; the list key is `Availabilities`, and reading `BookableItems` silently yields an empty list. The same `Availabilities` key also appears nested under `StaffMembers[]` from `getScheduleItems`, where it serves schedule display rather than booking discovery. See "getBookableItems" in `docs/API.md` for the distinction and use cases.

**Parameters:**
- `sessionTypeIds` (required): Service types
- `locationIds` (optional): Locations
- `staffIds` (optional): Specific staff
- `startDate` (optional): Search from
- `endDate` (optional): Search until
- `appointmentId` (optional): Appointment ID for rescheduling

**Reads:** only the `Availabilities` list of the response, the one list key `docs/openapi.json` documents for `GetBookableItemsResponse`. Other keys are ignored. All pages are fetched through `fetchAllPages`.

#### `getActiveSessionTimes`
Get the active session start times: the business-hours increments at which a session can start. This is not bookable availability; use `getBookableItems` for that. A booking's start must also be one of these times.

**Parameters:**
- `scheduleType` (optional): Type filter (`All`, `Class`, `Enrollment`, `Appointment`; default `All`)
- `sessionTypeIds` (optional): Session types
- `startTime`, `endTime` (optional): Time-of-day window
- `days` (optional): Days of week

**Returns:** `{ activeTimes: string[], bySessionType: [{ sessionTypeId, activeTimes }], totalActiveTimes }`. Times are `HH:MM:SS` strings.

#### `getScheduleItems`
Get detailed schedule availability.

**Parameters:**
- `locationIds` (optional): Locations
- `staffIds` (optional): Staff members
- `startDate` (optional): Start date
- `endDate` (optional): End date

### 🎓 Enrollments (Courses/Workshops)

Mindbody has no enrollment record of its own. An enrollment is a class schedule whose program has `ScheduleType: Enrollment`; each session is a class on that schedule; a client's seat in a session is a visit on the client's schedule. The visit record carries no enrollment marker (`VisitType`/`TypeGroup` are identical for enrollment and drop-in visits on the sandbox), so the tools resolve each visit's class and keep it only when the class's program is an enrollment program. Changing a client's dates has no API operation: cancel the sessions with `cancelEnrollmentVisits`, then `addClientToEnrollment` again with `enrollOpenDates` or `enrollDateForward`.

#### `getEnrollments`
List enrollments scheduled at the site (`GET /enrollment/enrollments`, paginated, list key `Enrollments`). Each row is a ClassSchedule; its `id` is the `classScheduleId` that `addClientToEnrollment` takes. Sessions are not included (`Classes` is null on this endpoint); use `getClasses` with `classScheduleIds` for them.

**Parameters** (all optional; these are the only filters the spec defines):
- `locationIds`, `staffIds`, `programIds`, `sessionTypeIds`, `classScheduleIds`
- `startDate`, `endDate`: default today through 365 days ahead in the site's zone

**Returns:** `{ enrollments: [{ id, name, description, courseId, courseName, programId, programName, sessionTypeId, sessionTypeName, staffId, staffName, locationId, locationName, semesterId, startDate, endDate, startTime, endTime, days, allowOpenEnrollment, allowDateForwardEnrollment, isAvailable }], totalEnrollments }`

#### `addClientToEnrollment`
Book one client into one enrollment (`POST /enrollment/addclienttoenrollment`). Body field names follow the spec exactly: `ClientId`, `ClassScheduleId` (singular), `EnrollDateForward`, `EnrollOpen`, `Waitlist`, `WaitlistEntryId`, `SendEmail`, `Test`. The sandbox refuses a plural `ClassScheduleIds` with `MissingRequiredFields`.

**Parameters:**
- `clientId` (required)
- `classScheduleId` (required): the enrollment `id` from `getEnrollments`
- `enrollDateForward` (optional): book every session from this site-local date-time on (the enrollment must allow date-forward enrollment); takes priority over `enrollOpenDates`
- `enrollOpenDates` (optional): book only these session date-times (the enrollment must allow open enrollment)
- `waitlist` (optional, default false), `waitlistEntryId` (optional), `sendEmail` (optional, default false), `test` (optional, default false: validate only)

**Returns:** `{ success, classScheduleId, name, sessions: [{ classId, startDateTime, endDateTime, totalBooked }], message }`. With neither date option the client is booked into the whole enrollment.

**Duplicate guard.** Mindbody books the same client into the same session twice without complaint (verified on the sandbox). Before writing, the tool reads the enrollment's window (`GET /enrollment/enrollments`) and the client's sessions in it; if the client already holds a seat in any session the request would book, nothing is booked and the message lists the held visit IDs. Late-cancelled visits and waitlist entries do not count as seats, and `waitlist: true` requests skip the check. An enrollment the read does not return holds no seats, so the booking is sent and Mindbody decides.

#### `getClientEnrollments`
A client's enrollments with every session they hold, grouped by enrollment. Reads `GET /client/clientschedule` (paginated, `IncludeWaitlistEntries: true`), then `GET /class/classes` by `ClassIds` (paginated, in chunks of 50) to resolve each visit's class. A visit is kept only when its class's `ClassDescription.Program.ScheduleType` is `Enrollment`; drop-in classes and appointments are excluded.

**Parameters:**
- `clientId` (required)
- `startDate`, `endDate` (optional): default today through 365 days ahead in the site's zone, so past sessions appear only when `startDate` is given

**Returns:** `{ enrollments: [{ classScheduleId, name, programId, programName, staffId, staffName, locationId, locationName, semesterId, sessions: [{ visitId, classId, startDateTime, endDateTime, signedIn, lateCancelled, missed, makeUp, isWaitlisted, waitlistEntryId }], totals: { sessions, attended, missed, lateCancelled, waitlisted } }], totalEnrollments, totalSessions }`. `visitId` is what `cancelEnrollmentVisits` takes.

#### `cancelEnrollmentVisits`
Cancel 1 to 3 future enrollment sessions for one client, by visit ID, via `POST /class/removeclientfromclass` (`ClientId`, `ClassId`, `VisitId`, `LateCancel`, `SendEmail`). This is the only path that drops a client from an enrollment.

**Parameters:**
- `clientId` (required): owner of every visit
- `visitIds` (required): 1 to 3 visit IDs (`MAX_ENROLLMENT_CANCELLATIONS_PER_REQUEST`), no duplicates
- `lateCancel` (optional, default false; bounded by the late-cancel window as in `cancelAppointments`; rules match the visit's `ProductId`, program and session type), `sendEmail` (optional, default false)

**Guards.** All are checked before any cancellation is sent:
- One client per call; 1 to 3 IDs; no duplicates.
- The site timezone must resolve (see "Dates and timezones"); otherwise nothing is written.
- Each visit must be on the client's own schedule (`GET /client/clientschedule`, today through two years out). A visit that belongs to someone else, or is outside that window, is reported as "not found for this client".
- Each visit must be a booked enrollment session: not an appointment (no `ClassId`), not a waitlist entry, and its class must belong to an `Enrollment` program (a drop-in class is refused with a pointer to `removeClientFromClass`).
- Each session must start in the future in the site's zone, and the visit must not already be late-cancelled or signed in. Mindbody's `Missed` flag is not a guard: the sandbox sets it on every future, not-yet-attended enrollment visit.

All-or-nothing: if any ID fails a guard, nothing is cancelled and `rejected` gives the reason per ID. If a lookup fails, nothing is cancelled. Once the guards pass, cancellations are sent one at a time; if one write fails, the ones already made stand and are listed in `cancelled`, and the failing ID is in `rejected`.

**Returns:** `{ success, cancelled: [{ visitId, classId, classScheduleId, startDateTime }], rejected: [{ visitId, reason }], message }`

## Architecture & Performance

### High Performance
- Built on Bun runtime for 4x faster execution
- Intelligent caching system (5-min classes, 60-min static data)
- Automatic retry with exponential backoff for GET requests
- Rate limit aware (2000 req/hour limit)

### Pagination
Every Mindbody GET that accepts `Limit`/`Offset` in `docs/openapi.json` is read through `fetchAllPages` (`src/api/client.ts`). It asks for 200 rows per page (`DEFAULT_PAGE_SIZE`; callers may pass another page size), advances `Offset` by the rows actually received, and, when the server reports `TotalResults`, keeps going until that many rows are collected. It never returns a silently truncated list: it throws after `MAX_PAGES` (100) pages, or when the server ignores `Offset` and repeats a page.

Gate 13 enforces this with the type checker. `src/api/specPaths.ts`, generated from the spec (`bun run spec:paths`), types the client's paths: a paged path compiles only through `fetchAllPages`, and a path the spec does not define, or one typed `string`, does not compile. A runtime guard in `MindbodyApiClient` also throws on a paged GET sent without `Limit`/`Offset`, and no `axios` or `fetch(` may appear outside `src/api/`; oxlint also restricts `fetch`, `node:http(s)` and `undici` to sanctioned files, with the inbound transport files exempted. `tests/pagination-gate.test.ts` (run by `bun run check`) checks all of this is in place. There is no allowlist, so fix a violation by paging the call, never by exempting it. When you add an endpoint that the spec paginates, call it through `fetchAllPages`. See [docs/quality-gates.md](docs/quality-gates.md).

### Authentication
- OAuth 2.0 with automatic token refresh
- Secure credential management via environment variables
- Site-specific authentication support

### Error Handling
- User-friendly error messages
- Graceful API failure handling
- Detailed debug logging available

## Common Use Cases

### Daily Operations
```
"Show me today's yoga classes"
"Check in Sarah Johnson" 
"Book John into the 6pm Vinyasa class"
"Who's on the waitlist for tomorrow's Hot Yoga?"
```

### Staff Management
```
"Get Alexia's teaching schedule this week"
"Find a substitute for Maria's Thursday class"
"Show me which instructors teach Pilates"
"What appointments does Dr. Smith have today?"
```

### Client Services
```
"Add new client Jennifer Wilson"
"What's Michael's attendance this month?"
"Show Sarah's active memberships"
"Get client balance for ID 12345"
```

### Sales Operations
```
"What class packages are available?"
"Show me unlimited membership options"
"Process purchase of 10-class package for Amy"
"What products do we sell online?"
```

### Business Analytics
```
"How many spots available in this week's classes?"
"Show class attendance by instructor"
"Get waitlist counts by class type"
"List all studio locations and hours"
```

### Salon/Spa Appointment Lifecycle
One appointment, followed from booking to checkout. Each step names its tool.
```
"Book Sarah Johnson a 60-minute massage with Lena on Friday at 2pm"
"Move Sarah's Friday massage to 3pm"
"Check Sarah in for her massage"
"Check Sarah out and charge the massage to her card"
"Cancel Sarah's Friday massage"
```
- **Book:** `getBookableItems` finds a window, then `addAppointment` books it (`clientId`, `staffId`, `locationId`, `sessionTypeId`, `startDateTime`). A window is not enough: the start must be one of the session type's active times (`getActiveSessionTimes`), or Mindbody refuses it with `InvalidBookingTime`. Choose a `startDateTime` on one of those times.
- **Reschedule:** `updateAppointment` with a new `startDateTime`.
- **Check in:** `updateAppointment` with `execute: "arrive"` marks the appointment arrived. `addClientArrival` checks the client in at the location. It is a no-op in the live tier by decision, because it consumes a paid visit (see [No-op policy](tests/live/README.md#no-op-policy)).
- **Check out:** `checkoutShoppingCart`. Pay with the pricing option that covers the appointment: find it with `getServices` filtered by `sessionTypeIds` (an array, e.g. `[sessionTypeId]`), and send that service as the cart item with the booked appointment's ID in `appointmentIds`, so the sale reconciles it. Pick the service with `resolveCheckoutService(staffId, sessionTypeId)`, which reads the local pricing map (see docs/API.md, "Pricing map"); stop and ask on any status other than `resolved`.
- **Cancel:** `cancelAppointments` (`clientId`, `appointmentIds`). It works only before check-out. A checked-out appointment is `Completed`, and the guard refuses it.

Before the write-committing live tier, a tester can run the read-only preflight in [`docs/beta-smoke.md`](docs/beta-smoke.md): it proves credential resolution, staff-token attachment and representative read-only tools against the sandbox without writing a record. The live tier ([`tests/live/README.md`](tests/live/README.md)) runs this lifecycle against the Mindbody sandbox. By default it covers booking, reschedule, appointment arrival, a comp-paid checkout, a contract purchase funded by account credit, and cancellation (which the checkout prevents: the appointment is re-noted as a LEFTOVER instead). One workflow is a deliberate no-op there: `addClientArrival`, because it consumes a paid visit. See the [No-op policy](tests/live/README.md#no-op-policy). The tier has run against the sandbox with authentication; its last recorded result is in that file's Status section, and the field behaviour it asserts is still being verified.

## Configuration

### Required Environment Variables

Set them as 1Password references — in the shell, or in a gitignored references file passed to `op run --env-file` — never as values. With the default local + shared setup all four are required; with `MINDBODY_CREDENTIAL=oauth` only the API key and site are (see "Deployment and credential"):
```
MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field>
MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field>
MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field>
MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field>
```

### Optional Settings
```
MINDBODY_API_URL=https://api.mindbodyonline.com/public/v6
CACHE_TTL_MINUTES=5
MCP_SERVER_NAME=mindbody-mcp
MCP_SERVER_VERSION=2.0.0
# MINDBODY_SITE_TIMEZONE=America/Los_Angeles  # Fallback only; normally read from the API
# MINDBODY_PRICING_MAP_DIR=/path/outside/repo  # Holds pricing.<siteId>.json (staff titles, session-type services)
# MINDBODY_LATE_CANCEL_WINDOW_HOURS=24  # lateCancel is refused unless set; then only within N hours of the start
# MINDBODY_LATE_CANCEL_WINDOW_RULES='[{"serviceId":10,"hours":2},{"programId":3,"hours":24}]'  # Per-service windows, first match wins
# MCP_AUTH_TOKEN=...  # SSE only: bearer token clients must send; required unless MCP_HOST is loopback
# MCP_ALLOWED_HOSTS=mcp.example.com  # SSE only: Host values accepted (403 otherwise); unset = loopback only
# MCP_ALLOWED_ORIGINS=https://app.example.com  # SSE only: Origin values accepted; unset = not checked
# MCP_CORS_ORIGIN=*  # SSE only: Access-Control-Allow-Origin, one origin or *; no Allow-Credentials is sent
# MCP_DNS_REBINDING_PROTECTION=false  # SSE only: opt out of the Host/Origin check
MCP_READ_ONLY=  # true/1/false/0; unset = read-only for every site; sandbox launchers set false; --read-only/--no-writes and --allow-writes override
# MINDBODY_DEPLOYMENT=local  # local (default) or remote; remote needs MINDBODY_CREDENTIAL=oauth, http and Cloudflare Access
# MINDBODY_CREDENTIAL=shared  # shared (default) or oauth; local + oauth signs in with bun run signin
# MINDBODY_TOKEN_STORE_DIR=<dir>  # oauth only: encrypted per-(site, sub) token records; required for remote (on the volume), default ~/.mindbody-mcp/tokens for local
# MINDBODY_TOKEN_STORE_KEY=<base64-32-byte-key>  # oauth only: AES-256-GCM key; required for remote (openssl rand -base64 32), generated into ~/.mindbody-mcp/token-store.key for local when unset
# MINDBODY_OAUTH_CLIENT_ID=<web client id>  # OAuth client that issued the stored tokens; a change is a mass sign-out
```

### Read-only mode
Write tools are hidden and rejected, and only `GET`, `HEAD` and `OPTIONS` reach Mindbody (plus the internal `POST /usertoken/issue` and `/usertoken/renew`), when read-only mode is active. It is on by default for every site, sandbox included; the sandbox launchers (`dev:sandbox`, `launch:sandbox`, sandbox sidecar) set `MCP_READ_ONLY=false` unless it is already set. A direct `tools/call` to a write tool returns an error naming `MCP_READ_ONLY` and the tool before any tool code, request, cache change or pricing-map write, `test` dry runs included. Reads are unchanged. `MCP_READ_ONLY` accepts `true`/`1`/`false`/`0` case-insensitively; any other value refuses startup. `--read-only` (alias `--no-writes`) and `--allow-writes` override it. A flag override logs one stderr line naming the flag, the incoming value and the result. `launch:prod` is read-only even with `MCP_READ_ONLY=false` in the shell; writes need `--allow-writes --confirm-prod-writes`.

### Deployment and credential
Two settings choose, once per process, where the server runs and whose Mindbody credential it uses. `MINDBODY_DEPLOYMENT` is `local` (the default) or `remote`; `MINDBODY_CREDENTIAL` is `shared` (the default) or `oauth`. Three combinations are allowed; any other, and any unknown value, refuses startup with a message naming the allowed ones:
- **local + shared** (neither setting set): one source login for the whole process, and `MINDBODY_SOURCE_NAME`/`MINDBODY_SOURCE_PASSWORD` are required. Serves `stdio`, `sse`, or `http` on a loopback host.
- **local + oauth**: one staff member's own Mindbody login, on their own machine. Serves `stdio`, or `http` on loopback with `MCP_ALLOW_UNAUTHENTICATED=true`; not `sse`. Sign-in is a command, `bun run signin` (see "Local sign-in" below).
- **remote + oauth**: an internet-facing server for many staff. Serves only `http` behind Cloudflare Access (`CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`), and refuses `MCP_ALLOW_UNAUTHENTICATED` and headless callers (Access service tokens, identified by `common_name` with no email).

`local` serves `http` only on a loopback host, so an internet-facing `http` server must be `remote + oauth`; remote with the shared login is refused. `MINDBODY_AUTH_MODE` was removed: any value refuses startup and names the two settings (`per-user` is now `MINDBODY_DEPLOYMENT=remote` with `MINDBODY_CREDENTIAL=oauth`). With either `oauth` combination the Mindbody credential is resolved per request from an encrypted token store (`src/api/callerContext.ts`, `src/api/tokenStore.ts`, `src/api/fileTokenStore.ts`), so the source credentials are neither required nor read and `/usertoken/issue` is never called. Both need the Web OAuth client's `MINDBODY_OAUTH_CLIENT_ID`, `MINDBODY_OAUTH_CLIENT_SECRET` and `MINDBODY_OAUTH_REDIRECT_URI` (an `https` URL registered on that client exactly as written). A Mindbody Web client allows only the hybrid flow (`code id_token`, with a nonce); the id_token is verified (RS256 signature against Mindbody's JWKS, `iss`, `aud`, `exp`, `nonce` and `c_hash`) before the code is exchanged, and the S256 PKCE challenge and the single-use, caller-bound state also protect the flow. The token is stored only after the staff user type and site checks pass.

**Remote + oauth.** The store is one AES-256-GCM-encrypted file per `(site, sub)` under `MINDBODY_TOKEN_STORE_DIR`, keyed by `MINDBODY_TOKEN_STORE_KEY` (base64, exactly 32 bytes); both are required at startup and the directory must be writable. Put the directory on the Railway volume so records survive App Sleeping, restarts and deploys. A record that cannot be decrypted or parsed is treated as absent and removed, so changing the key signs everyone out instead of crashing the server; a changed `MINDBODY_OAUTH_CLIENT_ID` also signs everyone out and is reported as such. Sign-in is served on the HTTP transport at `/oauth/start` and `/oauth/callback`, behind Cloudflare Access: the caller signs in to Mindbody's staff form for `MINDBODY_SITE_ID`, and the token is stored for their Access identity. The authorize request uses `form_post`, and the redirect URI is `https://<hostname>/oauth/callback`. The callback is a cross-site POST from the identity provider, so the Cloudflare Access application cookie must keep `SameSite=None` (the default); `Lax` or `Strict` drops it and the callback answers 401. An operator lists stored callers or removes one person's record with `bun run scripts/token-store-admin.ts` (see [Removing a person](docs/RAILWAY.md#removing-a-person)).

**Local sign-in (local + oauth).** Sign-in is copy and paste; no local web server runs, so no certificate is needed.
1. In the Mindbody developer portal, create a Web OAuth client for local use, separate from any hosted client, and register a loopback redirect URI such as `https://127.0.0.1:8787/callback`. Nothing has to listen on that port. The portal refuses `http://` redirects.
2. Set `MINDBODY_DEPLOYMENT=local`, `MINDBODY_CREDENTIAL=oauth`, `MINDBODY_API_KEY`, `MINDBODY_SITE_ID`, `MINDBODY_OAUTH_CLIENT_ID`, `MINDBODY_OAUTH_CLIENT_SECRET` and `MINDBODY_OAUTH_REDIRECT_URI` (exactly the registered URI). 1Password is optional here: set them as `op://` references and run through `op run` (with `--no-masking` for sign-in), or as plain values in the MCP client's `env` block or a gitignored env file. Without 1Password the client secret sits in plain text on that machine.
3. With `op://` references, run `op run --no-masking -- bun run signin`; with plain values, run `bun run signin`. It prints a Mindbody sign-in link with `response_mode=fragment`. Without the no-masking option, `op` replaces the client ID and site ID in that link with `<concealed by 1Password>` and the link does not work. Sign in with your staff login. The browser then shows an error such as "can't reach this page"; that is expected, and the address bar holds the result after `#`. Copy the whole address and paste it at the prompt within 5 minutes (the id_token lives 300 s). The command checks that the address is the registered redirect, then runs the checks above, exchanges the code and stores the token. It reads the paste from the prompt, never from the command line, and prints none of it.
4. Start the server. Before sign-in every Mindbody tool call is refused with a message naming `startMindbodySignIn` and `bun run signin`, and nothing reaches Mindbody. The token renews from its refresh token as in remote mode, and a sign-in made while the server runs is picked up on the next call.

`bun run signout` removes the stored token. The store is under `~/.mindbody-mcp/tokens` unless `MINDBODY_TOKEN_STORE_DIR` is set. Its key is `MINDBODY_TOKEN_STORE_KEY` or, when that is unset, a key generated once into `~/.mindbody-mcp/token-store.key`, outside the store directory (created owner-only on macOS and Linux; on Windows it takes the user profile's permissions). The landing address stays in the browser's history, but its code is single use and already spent. Rotating the local client's secret means a new client, which signs out every local user.

**Sign-in from the chat.** With local + oauth the server also lists three tools, in read-only mode too, because they touch only the sign-in stored on this computer. `startMindbodySignIn` opens the sign-in page in the default browser and returns the same link with the steps; `completeMindbodySignIn` takes the pasted `address` and runs the same checks as `bun run signin`; `signOutOfMindbody` removes the stored token. It also offers one MCP prompt, `signInToMindbody`, whose message names `startMindbodySignIn`. If the browser already has a live Mindbody session, Mindbody skips the sign-in page and goes straight to the redirect, so the stored token belongs to whoever holds that session; sign out of Mindbody in that browser to change accounts. The address passes through the conversation; see "Design decisions" in `SECURITY.md`. No other mode lists the tools or the prompt. Code: `src/tools/localSignIn.ts`.

**Claude Desktop extension.** `bun run build:extension` packs `extension/manifest.json` and a Node bundle of `src/extension.ts` into `build/mindbody-read-only-<version>.mcpb`. It always runs local + oauth over stdio, read-only, whatever the environment says, and asks for the API key, site ID, client ID and client secret at install. Staff steps: [docs/INSTALL_MAC.md](docs/INSTALL_MAC.md).

In either `oauth` combination the caller's access token is renewed from its refresh token: before a request when it is within 60 s of expiry, and after any first 401, whatever its error code (one refresh, one replay; a second 401 fails the call, and a transient POST failure is still never retried). The 401 is not classified: no Mindbody error code for an expired token has been measured, so a classifier would be a guess. A permission 401 on a valid token comes back from the replay unchanged; only a transient refresh failure can mask it, and the record is kept so a retry recovers. If another request has already renewed the caller's token, the replay uses the stored token without refreshing again. Renewal for one caller runs under a per-caller lock, so concurrent requests share one refresh; a rotated refresh token is written to the store before the new access token is used; and every refreshed token is re-checked for the site, the staff user type and the same `sub`. A refused refresh (`invalid_grant` or `invalid_token`, no stored refresh token, or a failed check) deletes the record and fails with the sign-in message, while a transient failure (network error, timeout, 5xx, any other non-2xx reply, or a reply without an access token) fails the call but keeps the record, so an identity-provider outage never forces a mass sign-in. Do not deploy remote + oauth before cache keying.

### Late-cancel windows
The v6 API does not expose a site's late-cancel windows, so the operator states them. `MINDBODY_LATE_CANCEL_WINDOW_HOURS` is the default. `MINDBODY_LATE_CANCEL_WINDOW_RULES` is an optional JSON array checked first, in order; first match wins.
- A rule is `{ serviceId?, programId?, sessionTypeId?, hours }`: at least one id, every named id must match, ids positive integers, `hours` positive. Unknown keys are errors.
- `serviceId` is the pricing option (`Visit.ProductId`), not the client's purchase (`Visit.ServiceId`). Appointments carry no pricing-option id, so their rules key on `programId`/`sessionTypeId`.
- Fail closed: a rule that names an id the booking does not reveal refuses rather than being skipped; no match and no default refuses; malformed rules refuse every `lateCancel: true` before any lookup, naming the entry. `lateCancel: false` is never affected.
- With no rules set, behaviour and messages are exactly the single-window ones. Refusals and `cancelClientBooking`'s `decision.windowSource` name the rule that applied. Details: `docs/API.md`, "Per-service windows". Code: `src/utils/lateCancel.ts`.

### Dates and timezones
Mindbody takes and returns dates and times as the site's local time with no UTC offset (`2026-10-18T08:00:00`). Pass dates and times the same way; the server does the zone arithmetic. One exception is known: a sale's `SaleDateTime` carries a UTC time of day, which `getSales`, `getSale` and `getClientPurchases` convert (D-11).
- The site's IANA timezone comes from `GET /site/sites` (cached 60 minutes). `MINDBODY_SITE_TIMEZONE` is used only when that record has no usable zone.
- Default date ranges are the site's calendar date, not the host's.
- `cancelAppointments` compares start times in the site zone and refuses to write if the zone cannot be resolved. Read tools fall back to UTC for default ranges, with one warning on stderr.
- DST: an ambiguous wall time (fall back) resolves to the earlier instant; a nonexistent one (spring forward) moves forward by the gap.

## Best Practices

### Async code
- A promise-returning call is never a bare statement: `await` it, `return` it, assign it, or mark a deliberate discard with `void`.
- G14 fails a bare `client.*`, `mindbodyClient.*` or `fetchAllPages(...)` call in `src/`. Other promise-returning calls are left to review (Gates 4 and 4b); see `docs/quality-gates.md` and [#180](https://github.com/ProfitMarkHK/MindbodyMCP/issues/180).

### Searching
- Use exact names when known for better performance
- Provide date ranges to limit data returned
- Use IDs instead of names when available

### Booking
- Always check availability before booking
- Handle waitlist scenarios gracefully
- Verify payment requirements

### Caching
- Class data cached for 5 minutes
- Static data (locations, staff) cached for 60 minutes
- Cache clears automatically on write operations, for every site and principal
- Every entry is keyed by site and by the Mindbody principal whose credential fetched it (`src/cache/scope.ts`). `get`/`set`/`delete` are per principal; `getSiteWide`/`setSiteWide`/`deleteSiteWide` share an entry across principals of one site. Only site configuration is site-wide: the site record, locations, session types and class descriptions. Staff, classes and client data stay per principal until Mindbody is shown to give every staff member the same answer.
- The scope defaults to `MINDBODY_SITE_ID` and the source user (`sharedLoginScope`). STDIO uses that default, except with local + oauth, where each tool call runs as the one local user in that user's scope. Each HTTP request runs in the cache scope chosen for the verified caller (`src/httpServer.ts`), and each SSE message runs in the shared-login scope. With the shared credential every caller keeps the shared login principal. With `oauth` the principal is the `sub` claim of the caller's stored Mindbody token, keyed with that token's site (`src/cache/callerScope.ts`): two callers signed in with the same Mindbody login share entries, a refreshed access token keeps them, and a caller with no stored token runs with the cache bypassed (`runWithoutCache`), so nothing is read or written for them.

## Troubleshooting

### Common Issues

**"Teacher not found"**
- Check exact spelling
- Try first name only or last name only
- Use getStaff to list all teachers

**"Class is full"**
- Check waitlist availability
- Suggest alternative times
- Show similar classes

**Rate limits**
- Implement request throttling
- Use caching effectively
- Batch operations when possible

**Empty results**
- Verify date ranges
- Check location filters
- Ensure teacher has scheduled classes

**`403` from `POST /usertoken/issue` (`StaffMemberNotFound` or `DeniedAccess`)**
- Run the web sign-in through the same 1Password environment as the probe
  (`op run --env-file … -- bun run scripts/mb-web-login.ts`), then re-probe with
  `./scripts/mb-auth-check.sh --client-id <id>`. A 403 while the API key and site
  still answer 200 most likely means the source user is missing its staff/site link;
  sign that user in through Mindbody's own web sign-in.
- Sign-in is proven for `StaffMemberNotFound`. A `DeniedAccess` that survives it
  needs credential rotation or a report to Mindbody.
- By hand on the sandbox, the shortest route is
  `clients.mindbodyonline.com/classic/home?studioid=-99` → **Staff sign-in** → the source
  email and password on `signin.mindbodyonline.com` ("This sign-in is for staff only"), which
  lands in the site `-99` business dashboard. The consumer "Sign In" on that page authorizes
  with `staff=False` and is the wrong door for a source account. Clear any prefilled email and
  password first; a password manager can substitute a different account. Verified 2026-12-11:
  sign-in alone cleared the refusal, with no reset and no lockout.
- Canonical steps, the safety guard and the headless caveat are in
  [`AGENTS.md`](AGENTS.md), "Recovering a refused user token". Incident history:
  [`tests/live/README.md`](tests/live/README.md).
- Do not work around it by dropping the token or sending the API key alone.

## Configuration for Development

### Environment Setup
Use 1Password references, never values — in your shell, or in a gitignored references file passed to `op run --env-file`:
```bash
MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field>
MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field>
MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field>
MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field>
MINDBODY_API_URL=https://api.mindbodyonline.com/public/v6
```
An env file is optional and may hold references only. Launch through `op run --` so each reference is resolved before the server starts; read directly, the server would receive the literal `op://` string.

### Running Locally with Claude Desktop
Update `~/Library/Application Support/Claude/claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "mindbody": {
      "command": "op",
      "args": ["run", "--", "bun", "run", "dev"],
      "cwd": "/path/to/MindbodyMCP",
      "env": {
        "MINDBODY_API_KEY": "op://<vault>/<item>/<api-key-field>",
        "MINDBODY_SITE_ID": "op://<vault>/<item>/<site-id-field>",
        "MINDBODY_SOURCE_NAME": "op://<vault>/<item>/<source-name-field>",
        "MINDBODY_SOURCE_PASSWORD": "op://<vault>/<item>/<source-password-field>"
      }
    }
  }
}
```

The `env` block holds references, not values; `op run` resolves them at launch.

## Debugging

### Enable Verbose Logging
The API client logs all requests and responses. Check console output when running `bun run dev`.

### Common Issues
- **"Teacher not found"**: Check exact spelling, try first/last name only
- **"Class is full"**: Check waitlist and alternative times
- **Auth failures**: Verify environment variables, check token expiry
- **Rate limits**: Use caching, batch requests, implement backoff

## Future Enhancements
- Webhook support for real-time updates
- Advanced reporting and analytics tools
- Multi-site synchronization
- AI-powered substitute recommendations
- Mobile app integration
- GraphQL API layer

---

<!-- BEGIN QUALITY GATES (managed) -->
## Definition of done. Quality gates

No task is **done-done** (safe to merge, ship, or close) until every applicable
quality gate below passes. Gates catch regressions and omissions. They do not
replace design or review judgement.

Run all gates with one command before marking any unit of work complete:

```bash
bun run check
```

The full, project-specific checklist lives in
[`docs/quality-gates.md`](docs/quality-gates.md). It names every gate, its exact command,
and the gates that are no-ops or gaps for this project. Keep it current.
Out-of-sync documentation is a bug.

Rules when a gate fails:

- Fix the code, not the gate. Do not weaken a test, silence a linter, or skip a
  doc update to force a green result.
- Fix all failures in the same session where practical, then re-run until every
  gate is green.
- Never commit or push secrets, even transiently.
<!-- END QUALITY GATES (managed) -->

<!-- BEGIN TEST-DESIGN GUIDANCE (managed) -->
## Test design: construction before a test

Before adding a test whose only assertion is that an invalid state cannot occur,
prefer a constructor, sum type, or parse boundary that makes the state
unrepresentable, and keep a boundary test that valid input is accepted and
invalid input rejected. Keep the test when the invariant is external, the
language cannot express it, or a cast or escape hatch bypasses the construction.
Never use this to skip coverage of valid behaviour: the test gates still require
tests.
<!-- END TEST-DESIGN GUIDANCE (managed) -->
