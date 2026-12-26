# Live end-to-end tier (opt-in)

A second, opt-in acceptance tier that runs the MCP server against a **real
Mindbody environment**. It is opt-in as a whole: it runs only when `MINDBODY_TEST_*`
credentials are configured (see Configuration). Every run writes real records to the
`-99` sandbox, including one comp-paid sale. It exists to catch the class of bug the hermetic tier
structurally cannot: "the code is correct against our stub and wrong against
Mindbody."

The hermetic tier (`tests/e2e-mcp-server.test.ts`) proves transport wiring,
tool registration and payload transformation against a local stub. This tier
proves the same wiring against the actual API, and therefore also proves the
credentials, the SiteId and the IP allow-list are set up correctly.

## Read-only preflight

Before running this write-committing tier, a tester can prove the configuration
without writing any Mindbody record:

```bash
op run --env-file .env.op-refs -- ./scripts/beta-smoke.sh --client-id 12345
```

It runs the credential probe, starts `scripts/dev-sandbox.ts` over STDIO, checks
`tools/list`, and calls a fixed set of read-only tools against `-99`. It writes
nothing and never uses `--save`. See [`docs/beta-smoke.md`](../../docs/beta-smoke.md).

## It is NOT part of `bun test`

The file is `mindbody-live.e2e.ts`. Bun auto-collects `*.test.ts`, `*_test.ts`,
`*.spec.ts` and `*_spec.ts`; `.e2e.ts` matches none of them, so a bare
`bun test` ignores this directory entirely. That is deliberate — this tier needs
credentials, writes records and talks to a rate-limited third party.

Run it deliberately, through the wrapper (see below):

```bash
scripts/live-e2e.sh
```

## Supplying the credentials — `scripts/live-e2e.sh`

The live tier must never be handed the operator's production `MINDBODY_*`
credentials, so its values live in a separate `MINDBODY_TEST_*` namespace. The
wrapper supplies them the same way `launch:sandbox` does: it reads the sandbox
1Password service account token from the OS credential store, resolves the
sandbox `op://` reference file with one `op inject`, and passes the values to the
test process under `MINDBODY_TEST_*`. Use the sandbox 1Password item, not the
production one; the tier's `-99` site check is the backstop if the wrong source
is used. The prod token and reference file are never read, and
`MINDBODY_OP_REF_FILE` is ignored here — there is no flag or variable that
selects the prod profile.

```bash
scripts/live-e2e.sh                 # resolve sandbox credentials, then run
scripts/live-e2e.sh --help
```

What it guarantees:

- Values already exported as `MINDBODY_TEST_*` are used as-is; only missing
  values are resolved from 1Password. A masked prompt fills anything still
  missing when the token or references file is not set up and a terminal is
  attached. With no terminal it exits `2`, naming what is missing.
- **No value is ever printed.** It reaches `bun` through the environment only,
  never as a command-line argument, so it cannot appear in `ps`, a process
  listing or shell history. The SAT goes only into the short-lived `op inject`
  child and is removed from the test process. `op`'s own diagnostic is not
  echoed, because it can quote a literal value accidentally left in the refs
  file; the wrapper names only the offending key.
- Both this process and the `bun test` child run with `--no-env-file`. A
  plaintext `.env` in the checkout cannot supply `MINDBODY_TEST_*` or put the
  server's `MINDBODY_*` secrets back into the child. Set
  `MINDBODY_TEST_API_URL` in the shell (not `.env`) if you need a non-default
  endpoint.
- No credential file is read or written. Every path the removed `--save` mode
  could use — the `~/.config` default, `$XDG_CONFIG_HOME`, and a relative or
  absolute `MINDBODY_LIVE_E2E_CREDENTIAL_FILE` override — is reported by path
  and the owner is told to delete it; contents are never opened. `--save` and
  `--no-load` exit `2`.
- `MINDBODY_TEST_SITE_ID` naming anything but `-99` is refused before any test
  runs, even when `SKIP_LIVE_E2E` is set. `SKIP_LIVE_E2E=1` otherwise returns
  before any keychain or 1Password call, so an explicit opt-out cannot raise a
  dialog or reach the network.
- Exit `2` means the wrapper refused or failed before the test tier ran (bad
  argument, wrong site, missing credentials). Exit `0` is a pass or a
  `SKIP_LIVE_E2E`; any other code came from the test tier. A 1Password failure
  with a terminal attached falls back to the prompt, so it does not by itself
  refuse the run.

Fully non-interactive — for CI, or for a caller that already holds the values:

```bash
MINDBODY_TEST_API_KEY=… MINDBODY_TEST_SOURCE_NAME=… \
MINDBODY_TEST_SOURCE_PASSWORD=… scripts/live-e2e.sh
```

Values already in the environment are used as-is and never re-prompted. Once
the tier starts, the script passes through its exit code. On Windows, run
`bun --no-env-file run scripts/live-e2e.ts` directly; the documented entry point
is the bash script.

**Who may run it:** only the project owner or someone they have given the
sandbox credentials to. Once a sandbox token is stored in the OS keychain,
an agent can run this tier unattended, and it writes real records to the shared
`-99` sandbox (see Cleanup). Do not install that token on a shared machine.

## Configuration

All credentials are read from a **separate namespace**, never from `MINDBODY_*`:

| Variable | Required | Meaning |
|---|---|---|
| `MINDBODY_TEST_API_KEY` | yes | Sandbox API key |
| `MINDBODY_TEST_SOURCE_NAME` | yes | Source name for the user-token flow |
| `MINDBODY_TEST_SOURCE_PASSWORD` | yes | Source password |
| `MINDBODY_TEST_SITE_ID` | no | Defaults to `-99`, the sandbox. **Any other value is refused.** |
| `MINDBODY_TEST_API_URL` | no | Defaults to `https://api.mindbodyonline.com/public/v6` |
| `SKIP_LIVE_E2E` | no | Explicit opt-out |

### Why a separate namespace

`bunfig.toml` sets `dotenv = true`, so a bare `bun test` loads the repo's `.env` into `process.env`. If this tier inherited a live credential from an env file or from the shell, it would create clients and appointments inside somebody's live account on the first run anyone made. A separate namespace makes that impossible rather than merely unlikely; the wrapper additionally runs both itself and the test child with `--no-env-file`, so a plaintext `.env` is not a credential path here.

The spawned server's environment is built by `buildLiveChildEnv` from the resolved `MINDBODY_TEST_*` values, not copied from the parent, and its cwd and `HOME` are an empty scratch directory. Proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, either case) are the one deliberate inheritance: unlike the hermetic suite, which points them at a dead port, this tier must reach the real internet and may need a corporate proxy. `SKIP_LIVE_E2E` is checked before the credentials and the SiteId, so an opted-out run prints no diagnostics about either.

Keep the live credentials in your shell environment, or in the sandbox 1Password item behind `~/.config/mindbody/sandbox.env` (see [`docs/SECRETS.md`](../../docs/SECRETS.md)). The wrapper resolves them into `MINDBODY_TEST_*` at run time; there is no saved credentials file. `.env.example` lists the names as **commented-out, empty** entries for reference, and never a value.

### Required Mindbody parameters are discovered, never hardcoded

Two endpoints this tier calls declare a required parameter beyond the site id,
and answer HTTP 400 with e.g. `LocationId is a required parameter.` when it is
missing:

| Endpoint | Required parameter | Supplied from |
|---|---|---|
| `GET /sale/contracts` | `LocationId` | `getLocations` (every location is tried) |
| `GET /appointment/bookableitems` | `SessionTypeIds` | `getSessionTypes`, filtered to the `Appointment` types (first 15) |

`-99` has about 66 Appointment-type session types, and the first 15 already
return over a hundred availabilities, so the suite sends at most 15
(`BOOKABLE_SESSION_TYPE_LIMIT`).

Both are derived **at run time** from this environment. A literal id seen in one
probe would be meaningless in another Mindbody environment — `-99` is shared
and resettable — so none is hardcoded anywhere in the suite.

If a discovery read fails, the dependent test does **not** send the request with
a null: it prints a `LIVE SKIP (loud)` block naming the value it lacked and why,
and `afterAll` prints a `LIVE E2E INCOMPLETE` summary listing every test that
did not run. A real skip is not possible: Bun decides `it.skip` and `it.skipIf`
while collecting the file, before any discovery test has run, so the only
run-time option is an early return. Bun counts such an early return as a pass, which is precisely why
that summary exists — **read it before trusting a green run.** The discovery
failure that caused it is itself a red test in the same run.

### SiteId guard

`MINDBODY_TEST_SITE_ID` is never allowed to be anything but `-99`. This tier
writes records, so a SiteId pointing at a live business is a **refusal**, not a
skip — it surfaces as a failing suite with the reason attached, because a
silently-skipped misconfiguration looks identical to a green run.

## Skip vs fail

There are exactly **two** automatic skips, and both are statements about the
machine rather than about the code:

1. `SKIP_LIVE_E2E` is set.
2. No `MINDBODY_TEST_*` credentials are configured.

Everything else fails. Specifically: a SiteId that is not the sandbox, HTTP 403
(the sandbox's IP allow-list), HTTP 404, HTTP 5xx, and any unexpected payload all
**fail the suite**. There is no "network is down, never mind" escape hatch,
because a gate that goes quietly green while testing nothing is worse than no
gate.

A banner is printed before any test runs stating the decision, the run token and
what the run writes — so "skipped" and "passed" are never
indistinguishable in a CI log.

## What it covers

| Area | Tests | Writes |
|---|---|---|
| Configuration | sandbox SiteId, no credential inheritance, STDIO + MCP handshake, host reachability | — |
| User token | `POST /usertoken/issue` outcome, token attached; a refused token fails closed (no API-key-only requests) | — |
| Clients | `getClients`; `getClients` with more than 20 `clientIds` (batched under the 20-id cap); `getClientFormulaNotes` (walks up to 40 clients for one with notes; also checks the no-id refusal); `getClientPurchases` (walks up to 20 clients for one with a purchase in the default window, then reads that sale back by `saleId` over a one-day window); `getClientSchedule` (default window for one client, then walks up to 40 clients from a year back for one with bookings and checks each row's `kind`, ids and flags; loud skip if none has any) | `addClient`, read-back, cleanup |
| Service definitions | `getSites` (site time zone), `getServices`, `getSessionTypes`, `getLocations`, `getStaff` | — |
| Orders | `getPackages`, `getProducts`, `getContracts`, `getCustomPaymentMethods`, `getSales` (month to date, with `matchAppointments` and `productsOnly`) | — |
| Appointments | `getBookableItems`, `getStaffAppointments`, `getServices` filtered to the booked session type | `addAppointment`, dry-run probe (`test: true`, issue #30), reschedule, arrive, read-back, cancel (or LEFTOVER re-note) |
| Cancellation guards | `cancelAppointments` refusals (read-only when the guards hold) | — |
| Booking-cancel resolver | `cancelClientBooking` refusals for two locators and an unmatched one (no write) | books the run's client into a future class (`addClientToClass`, `requirePayment: false`), then `cancelClientBooking` with `lateCancel: false` and a schedule read-back; a second booking cancelled the same way with `observeBalance: true`, asserting that both `impact` reads returned an account balance (a timestamp alone does not show that a read succeeded); loud skip if no class can be booked |
| Appointment checkout | — | `checkoutShoppingCart` with `AppointmentIds` and a Comp payment; runs by default, leaves one comp-paid sale |
| Custom-payment checkout | `getCustomPaymentMethods` (first method) | `checkoutShoppingCart` for the appointment's service, paid `Custom` with that method's id; no appointment; runs by default, leaves one sale |
| Dry-run checkout | `getSales` for the run's client, before and after | `checkoutShoppingCart` with `test: true` (Comp, matching and mismatched amounts); expects no new sale and the mismatch refused; leaves nothing |
| Contract purchase | `getContracts` (walked until one is purchasable), `getClientContracts` (read-back) | `purchaseContract` funded by account credit; runs by default, leaves one active ClientContract |

`addClientArrival` (`POST /client/addarrival`) is deliberately **not** in the
suite. It is a client-account check-in that consumes a paid visit, so the
sandbox refuses it for a fresh client, and it is not part of the salon
workflow: arrival there is marked on the appointment, by
`updateAppointment` with `execute: 'arrive'`, which is covered.

Mindbody endpoints the appointment lifecycle reaches through the MCP tools:

| MCP tool call | Mindbody endpoint | What it proves |
|---|---|---|
| `updateAppointment({ appointmentId, startDateTime })` | `POST /appointment/updateappointment` with `StartDateTime` | Reschedule persists: the read-back start time moved to the second slot |
| `updateAppointment({ appointmentId, execute: 'arrive' })` | `POST /appointment/updateappointment` with `Execute: arrive` | Appointment-level arrival: read-back status is `Arrived` |
| `cancelAppointments` with 4 ids, or another client's id | none — refused before any write | The count and ownership guards hold against real data; the appointment still reads back un-cancelled |
| `cancelAppointments({ clientId, appointmentIds: [id] })` | `GET /appointment/staffappointments`, then `POST /appointment/updateappointment` with `Execute: cancel` | The guarded happy path, used as cleanup when the appointment was not checked out (a Completed one is refused; see Cleanup); the appointment is returned before the cancel, and afterwards is either returned as `Cancelled`/`LateCancelled` or no longer returned (see "Sandbox facts") |
| `getServices({ sessionTypeIds: [booked type], locationId })` | `GET /sale/services` with `SessionTypeIds` and `LocationId` | Finds the pricing option that can pay for the booked appointment |
| `checkoutShoppingCart` item with that service and `appointmentIds: [id]`, Comp payment, `inStore: true` | `POST /sale/checkoutshoppingcart` with `AppointmentIds` on the cart item | The sale reconciles the booked appointment (runs by default); the appointment is read back and its status reported |

### Appointment lifecycle order

The salon/spa lifecycle runs on a single appointment, in this order. Bun runs
the tests in a file in declaration order across `describe` blocks, so the order
is fixed by the file layout.

1. `getBookableItems` is called once across the Appointment-type session
   types, with no staff or location filter, over a window starting two
   site-local days out. Each returned availability window becomes a booking
   candidate (distinct staff / session type / location), whose start is the
   first **active session time** inside the window at which the session still
   fits, plus a reschedule target: a valid start in a later window for the same
   staff, session type and location.
2. `addAppointment` books the first candidate for the client this run created.
   Exactly two Mindbody refusals move on to the next candidate, because
   availability cannot predict them: `InvalidBookingTime` and "The staff member
   is not an instructor for the requested service". Neither writes anything;
   every other refusal fails the test.
   Straight after, `getServices` is called with the BOOKED session type and
   location to find the pricing option that can pay for the appointment. An
   empty result is a `LIVE NOTE (loud)`, not a failure; the checkout
   then skips loudly.
3. `updateAppointment` reschedules it to the candidate's reschedule target
   (loud skip if the environment offers none).
4. `updateAppointment` with `execute: 'arrive'` marks it `Arrived`. If the
   sandbox reports success but the read-back is still `Booked` or `Confirmed`,
   the test passes with a `LIVE NOTE (loud)`; any other status fails.
5. Two `cancelAppointments` calls that the guards must refuse: one with four ids
   (one over the limit of 3, including the real appointment so a broken guard
   would be observable), and one naming another client (loud skip if the
   sandbox has no other client). The appointment is read back after each and
   must still be returned (cancelled rows are hidden) with a non-cancelled status.
6. `checkoutShoppingCart` sells the appointment's pricing option
   against it, paid with a Comp payment. The appointment is then read back and
   its status reported (`Completed` or still `Arrived`; neither is asserted).
7. Cleanup, in its own final `describe` block: the appointment is read back
   (it must be returned), `cancelAppointments` cancels it, and the read-back
   afterwards must show it `Cancelled`/`LateCancelled` or no longer return it.
   The test prints which.

Every write uses a run-unique token (`livee2e-<time>-<rand>`) in its name, notes
or email, so a leftover is identifiable in the Mindbody UI. Email addresses use
the RFC 2606 reserved `.invalid` TLD, which can never resolve, so no message can
be delivered even if a sandbox ignores `SendAccountEmails`.

## Cleanup — read this

A default run writes one client, one appointment, one comp-paid sale, one custom-paid
sale, one account-credit contract and two class seats. The run cancels both class seats
itself. The sales and the contract stay: see "Comp-paid checkout and on-account contracts
run by default" below. The client and the appointment are cleaned up differently:

- **Clients cannot be deleted.** v6 exposes no delete or archive endpoint. The
  full endpoint list has `client/mergeclients`, `client/terminatecontract` and
  `client/suspendcontract`, but nothing that removes a profile. The client is
  renamed to a `LEFTOVER` marker and its id is printed by `afterAll`. `Client`
  has an `Active` flag, but no v6 write endpoint sets it, and `updateClient`
  does not pass it through. This is a
  limitation of the Mindbody v6 API surface, not an oversight.
- **Appointments are cancelled.** The cleanup test calls the guarded
  `cancelAppointments` tool for this run's appointment and verifies the cancel
  against a read-back taken before and after it (the sandbox hides cancelled
  rows, so "no longer returned" counts). The `LEFTOVERS` block then prints
  `appointment id: N (cancelled)`: nothing to purge by hand. That is the path when
  the checkout did not run (no pricing option for the booked session type). After a
  comp-paid checkout the appointment is `Completed` and takes the next bullet.
- **Except when it was checked out.** The comp-paid checkout runs in every default
  run, and in the verified run it moved the appointment to `Completed`. The cancel guard refuses Completed
  appointments, so cleanup falls back to re-noting it with a `LEFTOVER` marker
  and prints the reason. The `LEFTOVERS` block then shows it as
  `appointment id: N (LEFTOVER — …)`. Any other refusal of this run's own
  appointment is a test failure.

`updateAppointment` itself does not cancel: passing `execute: 'cancel'` or
`'latecancel'` is refused client-side, so `cancelAppointments` is the only
cancel path, and the only one the cleanup uses.

`afterAll` prints every leftover id on every run that actually started. For the two
sales it prints the shopping cart id, because the `checkoutShoppingCart` tool does not
surface the sale id: find the sales with `getSales` for the printed client. It also prints how
many class seats were booked and cancelled, and names any class still booked.

## Comp-paid checkout and on-account contracts run by default

`checkoutShoppingCart` runs in every live run, with no flag. This is the project owner's decision: a `Comp` payment moves no money and needs no payment method, so checking out a service with one is testable against the sandbox. It was verified live on 2026-10-17: Mindbody committed the sale, and the booked appointment read back as `Completed`.

`purchaseContract` also runs by default, funded by account credit. `UseAccountCredit` is a boolean meaning "bill this to the client's account balance", not a payment instrument: the sandbox accepts it against a zero balance, commits the contract and leaves the charge on account. It is the only one of the endpoint's four payment options this server exposes — it takes no card numbers, stored-card ids or bank details.

Purchasability is not readable. `getContracts` lists 11 contracts at location 1 and the API refuses 9 of them there ("Contract <id> cannot be purchased at location 1"), with no field on the contract saying which. The test therefore walks the discovered list and keeps the first the API accepts; a refusal writes nothing, so the attempts before it are free. Because the committed contract cannot be deleted, it is reported in the LEFTOVERS banner.

Both Mindbody endpoints accept `Test: true`, which validates without committing.
The MCP server exposes it on `checkoutShoppingCart` (default `false`) but not on
`purchaseContract`. The checkout tests below omit it on purpose so their sales
commit; the separate `checkoutShoppingCart test: true records no sale and checks
payments (issue #31)` test sends it and leaves nothing. The purchase below therefore always
commits through this server:

- `checkoutShoppingCart` creates a Sale with tax lines and a payment
  transaction. `returnsale` can reverse it but is not exposed either, and a
  return is a second record, not a deletion. In this tier the sale is tied to
  the booked appointment through `AppointmentIds`, using the pricing option
  that `getServices` returns for the booked session type and location (loud
  skip if there is none). Payment is `Comp`, for the service's price when
  `getServices` exposes it, else 0, with `inStore: true`. A reconciled
  appointment may become `Completed`, which the cleanup cannot cancel (see
  above). The test requires `success: true`, printing the tool's `message` if
  not; reads the appointment back and reports its status; and, if the
  response names no reconciled appointment, prints a `LIVE NOTE (loud)` saying
  the link is unverified by the response for that run. In the verified run the response
  named no reconciled appointment, so that note prints on every default run; the
  appointment's read-back status is what the run reports as evidence of the link.
- `purchaseContract` creates a ClientContract with an AutoPay schedule and an
  account-credit charge. `FirstPaymentOccurs: StartDate` bills immediately, so
  the resulting record carries a live recurring schedule attached to the client.
  On `-99` that client has no payment instrument, so there is nothing for a
  recurring charge to take; it is still a record that cannot be deleted, and it
  is listed in LEFTOVERS for that reason. On a site where the client has a real
  card the same call would be a genuine financial obligation, which is why this
  tier remains sandbox-only.

The `-99` sandbox is shared and its data is not private. Every default run leaves
records that this server cannot delete or reverse (one client, one `Completed`
appointment, one comp-paid and one custom-paid sale; see Cleanup), so putting this tier on a schedule
means accepting that growth.

## No-op policy

Some workflows need a real payment, or a paid visit, before Mindbody will
answer. The project owner has decided that no real payment details will ever be
supplied to any test environment. A workflow that requires one is therefore a
**deliberate no-op** in the live tier, not an incomplete run.

| Workflow | Why it is a no-op | How it appears in a run |
|---|---|---|
| `addClientArrival` | `/client/addarrival` consumes a paid visit (`Client requires payment`), and arrival is not part of the salon workflow | Not in the suite. Appointment arrival (`updateAppointment` with `execute: 'arrive'`) is covered instead |

`purchaseContract` is **no longer** in this table. It was, on the assumption that
its four payment options were all real payment details. Three of them are;
`UseAccountCredit` is a flag that bills the client's account balance and needs no
instrument, so the sandbox accepts it with a zero balance and commits the
contract. The tool now exposes that one and the test runs (see "Comp-paid
checkout and on-account contracts run by default").

`Comp` payments are **not** no-ops either. A Comp payment moves no money and needs
no payment method, so `checkoutShoppingCart` with a Comp payment runs in every
default run. The rule that separates the two cases is whether the "payment" is an
instrument or just a flag:

- **An instrument** — card number, stored card, bank/direct-debit mandate — is a
  no-op. It will never be supplied to a test environment.
- **A flag** — `Comp`, `UseAccountCredit`, or a `Custom` method id (a tender type the site configured, such as paypal or a voucher) — is not a payment detail. A test that
  uses one is a real test and runs by default.

Rules for future tests:

- A workflow that needs a real payment or a paid visit is a no-op. It is never a
  loud skip, and no test sends a request that is known to be refused for lack
  of payment.
- Either leave it out of the suite, or declare it with `it.skip` and a
  `[NO-OP: <reason>]` name. Either way, add a row to the table above.
- A Comp payment moves no money, so a test that uses one is not a no-op.
  `checkoutShoppingCart` with a Comp payment stays in the suite and runs by default.
- Before declaring a workflow a no-op, check whether the "payment" it demands is
  actually an instrument. `purchaseContract` was wrongly parked as a no-op for a
  year's worth of runs because `UseAccountCredit` sits in the same
  `MissingRequiredFields` message as three real ones. Turning a no-op back into a
  real test still needs a decision from the project owner — but the reason to
  revisit is now "the field is a flag, not a card", not "Mindbody shipped a
  sandbox-only payment method".

## Sandbox facts

Learned from authenticated runs against `-99` on 2026-10-17. Each one shapes
the suite; none is hardcoded as an id.

- **Authentication works.** `POST /usertoken/issue` answers HTTP 200 and issues
  a token, and the server fails the call rather than falling back to the API key
  (`tests/auth-fail-closed.test.ts`). The auth
  test probes `getClientVisits` with a never-created client id and accepts only
  `ClientNotFound`, which can only come from an authenticated request.
- **`addClient` requires a birth date** on this site: without one it answers
  `The following are required: Birthday (Code: MissingRequiredFields)`. The
  suite sends `birthDate: '1990-01-01'`.
- **Appointment discovery must start from availability.** Picking a staff
  member, a location and a session type separately lands on combinations with
  no availability. `GET /appointment/bookableitems` returns `Availabilities`
  (the server maps that key), and each item is a **window**
  (`StartDateTime`–`EndDateTime`) for one staff member, session type and
  location.
- **A window's start is not necessarily bookable.** Booking at it can answer
  `The appointment must start on an active time. (InvalidBookingTime)`: a start
  must also be one of the session type's active session times (for session type
  23, `06:00:00` to `21:00:00` every 30 minutes). The suite reads those from
  `GET /appointment/activesessiontimes` **directly**, as a discovery aid; the
  sandbox returns plain time strings there. The suite does not assert on the
  MCP `getActiveSessionTimes` tool.
- **Availability includes staff who cannot take the booking.** Some windows
  belong to staff without a pay rate for the service, refused with "The staff
  member is not an instructor for the requested service". Only a booking
  attempt reveals it, so several candidates are kept.
- **Cancelled appointments are hidden.** `GET /appointment/staffappointments`
  does not return them (a sample of 100 had NoShow, Completed, Arrived, Booked
  and Confirmed, and no Cancelled). A cancel is verified as "returned as
  cancelled, or no longer returned, having been returned just before".
- **Client arrivals need a pricing option.** `POST /client/addarrival` for a
  fresh client answers `Client requires payment. (Code: ValidationFailed)`,
  also with `Test: true`. That is why `addClientArrival` is not in the suite;
  appointment arrival (`execute: 'arrive'`) is.
- **Only the session type's pricing option pays for an appointment.**
  `GET /sale/services?SessionTypeIds=[23]&LocationId=1` returns exactly the
  option that pays for session-type-23 appointments (id `1395`, "Nutrition
  Consulatation", price 30). Unfiltered, the first service is a class package,
  and checking that out against an appointment fails with
  `No provided services can pay for the given appointments (Code:
  ServiceDoesNotPayForAppointment)`. The suite discovers the service with the
  filtered call; the id is not hardcoded.
- **A reconciling checkout is accepted.** In a Test-mode probe,
  `{ Items: [{ Item: { Type: 'Service', Metadata: { Id: '1395' } }, Quantity: 1,
  AppointmentIds: [<booked id>] }], Payments: [{ Type: 'Comp', Metadata:
  { Amount: 0 } }], InStore: true, LocationId: 1 }` succeeds (an `Amount` of
  the price, 30, is accepted too). The suite's checkout does not send `Test: true`, so it
  commits a real sale (see "Comp-paid checkout runs by default"). The response's `CartItems[].Appointments`,
  `CartItems[].AppointmentIds` and top-level `Appointments` are all **empty**
  arrays, so the checkout test does not fail on an empty reconciliation list:
  it prints a loud note and reports the appointment's read-back status instead.
- **`purchaseContract` succeeds with no payment details, via account credit.**
  Without one of CreditCardInfo, StoredCardInfo, UseDirectDebit or UseAccountCredit
  it answers `At least one of the following parameters must be passed:
  CreditCardInfo, StoredCardInfo, UseDirectDebit, UseAccountCredit (Code:
  MissingRequiredFields)`. `UseAccountCredit: true` satisfies it on a client whose
  balance is zero: the contract commits, `ClientContractId` is returned, and the
  sale is paid `Account` (PaymentType 16). It is a flag, not an instrument — no
  card, no bank details, no stored card. The tool exposes it and nothing else, so
  the test runs on every default run.
- **Most listed contracts cannot be purchased at the location that lists them.**
  Location 1 lists 11 and refuses 9 ("Contract <id> cannot be purchased at
  location 1"); location 2 lists 11; location 98 lists 7. Nothing on the contract
  says which are sellable, and the first one listed is not: on 2026-10-20
  `contracts[0]` was 356 (refused) and the accepted ones were 347 and 320. So
  `purchaseContract` walks the list and keeps the first accepted; the refusals
  write nothing.
- **`ClientContract` has two id fields that mean different things.**
  `Id` is the ClientContract id and is what `purchaseContract` returns as
  `ClientContractId`; `ContractID` is the catalog contract that was sold. One
  verified purchase read back as `Id` 16045 / `ContractID` 347 / contract 347 /
  `AutopayStatus: "Active"`. Match a read-back on `id`, not `ContractID`.
- **Time zone.** The site is `America/Los_Angeles`; the development host is
  `Asia/Hong_Kong`, 15 hours ahead. Every Mindbody date-time is site-local with
  no offset. The suite reads the zone from `getSites`, computes every "today"
  in it with `Intl.DateTimeFormat`, and compares date-times as strings, never
  through `new Date`.
- **Contracts exist at every location** (11 / 11 / 7 at locations 1 / 2 / 98 on
  2026-10-17). `getContracts` is tried at each location and asserted, and the ids
  at the first location that lists any are handed to `purchaseContract`.
- **`updateClient` needs `Client` nested and `CrossRegionalUpdate: false`.**
  Sent at the top level it answers `Client (Code: MissingRequiredFields)`; with
  `Client` nested but cross-regional updates left at the default, the sandbox
  answers "The current site does not belong to a region".
  `src/tools/clientProfile.ts` now sends both, and the client-cleanup rename
  test passes.

## Status

**Runs end to end against the authenticated `-99` sandbox.** A default run books, reschedules, arrives, guard-checks, checks out with a comp payment, then either cancels the appointment or re-notes it as a LEFTOVER, sells the same service again paid with a custom payment method, and buys a contract with account credit. Last default result on 2026-11-16, on master:

```
 36 pass
 0 fail
Ran 36 tests across 1 file.
```

With `SKIP_LIVE_E2E=1` every test in the file skips.

On the #26 branch (`observeBalance`, one more test), the same day: 37 pass, 0 fail.

On the #30 branch, the same day: 35 pass, 0 fail (before #81). Its dry-run probe passed: `updateAppointment` with `test: true` and new notes answered `dryRun: true`, and the re-read showed the booking's notes (`live-e2e <run token>`), times, staff and status unchanged. On master the default run gains this one test.

The tallies below this point are from the 2026-10-28 run (29 tests), kept for the field evidence they record.

- **No skips and no loud skips (2026-10-28).** Every test ran, including the two writes the older tally treated as financial edges: the comp-paid checkout and `purchaseContract`. The `it.skip` that used to sit at this point is gone — its premise ("requires real payment details") was wrong, because `UseAccountCredit` is a flag, not an instrument.
- **The contract purchase passed.** It walked the 11 contracts at location 1, was refused `356` ("Contract 356 cannot be purchased at location 1"), accepted `347` (Corporate Monthly Membership) and returned `ClientContractId` 16045. `getClientContracts` read it back as `Id` 16045 with `AutopayStatus: "Active"`.
- **The custom-payment checkout passed (2026-10-28).** `getCustomPaymentMethods` returned `23` "paypal" and `24` "Groupon Voucher" (the response reports `TotalResults: 0` beside them, which the tool ignores). The checkout sold service `1395` paid `{ Type: 'Custom', Metadata: { Amount, Id: 23 } }` and Mindbody committed the sale.
- **The comp-paid checkout passed.** It sold the appointment's pricing option (service `1395`, price 30) against the booked appointment with `Payments: [{ Type: 'Comp' }]`. Mindbody committed the sale, and the appointment read back as `Completed`. The response's reconciled-appointment arrays were empty, so the `LIVE NOTE (loud)` about the unverified link prints on every run.
- **Every appointment-lifecycle step ran:** client created, slot discovered from availability, appointment booked, the paying service found (`1395` for session type 23 at location 1), rescheduled, `execute: 'arrive'` read back as `Arrived`, both cancel guards refused, and the appointment sold through the comp-paid checkout. Cleanup then refused the `Completed` appointment and re-noted it as a LEFTOVER.
- `LEFTOVERS` on every default run: one client (no delete in v6), one `Completed` appointment, one comp-paid sale record, one custom-paid sale record, and one active auto-pay ClientContract. Each carries the run token (in the client's name, the appointment's notes and the payment's notes), so each is identifiable in the Mindbody UI. None can be deleted or reversed through this server.
- **The sandbox is shared and gets reset.** Between two runs on 2026-10-20 a concurrent reset removed every record an earlier run had left: the probe client returned HTTP 404 and `clientcontracts` came back empty. Nothing in this tier depends on state surviving one run — every id is re-discovered each time — but do not read a "missing leftover" as a bug in the suite.

- **`cancelClientBooking` passed (2026-11-16).** It booked the run's client into class 18223, cancelled it through the resolver (routed to `removeClientFromClass`, normal mode) and read the schedule back with the seat gone. Its refusal checks sent no write.
- **`getClientSchedule` passed (2026-11-16).** Client 100015484 read back 1 booking (an appointment) over the past year, and 0 in the default window.
- **`cancelClientBooking` with `observeBalance` passed (2026-11-16, #26 branch).** A second unpaid booking of class 18223 was normal-cancelled. The run printed a balance delta of 0, which needs an account balance from both reads. The pass itself did not show that: the test then asserted only the timestamps, which are set before each request. It now fails unless both reads return a balance; that stricter check has not been run live yet. The result was `observed: false` ("the visit carries no ServiceId"), because an unpaid booking has no paying service. The `observed: true` path (a pass's `Remaining` before and after) is covered by unit tests only: proving it live would consume a paid session.
- **The sandbox refused every user token on 2026-11-15** (`403 StaffMemberNotFound`, "Staff user was not found for this site"), which failed every authenticated live test. Restored by 2026-11-16.
- **The sandbox refused user tokens again on 2026-11-24** (`403 DeniedAccess`,
  "Staff identity authentication failed" on `POST /usertoken/issue`), while
  `GET /site/sites` answered 200 with the same API key and SiteId. Same shape as
  the 2026-11-15 refusal: the key and site are valid and the layer below them is
  rejected, so the live tier is unauthenticated until Mindbody restores the
  source credentials. Reported to Mindbody; no local change. Diagnose with
  `scripts/mb-auth-check.ps1`, and never work around it by dropping the token —
  API-key-only reads answer with a different data set (see `tests/auth-fail-closed.test.ts`).
  **Restored on 2026-11-26** with freshly provisioned sandbox credentials (source
  name and password rotated, API key unchanged): all four probe layers answered
  green, and `GET /client/clients` listed 4,467 clients again.
- **The sandbox refused user tokens again on 2026-12-02** (`403 StaffMemberNotFound`,
  "Staff user was not found for this site") on `POST /usertoken/issue`, while
  `GET /site/activationcode` and `GET /site/sites` both answered 200 with the same API
  key and SiteId `-99`. Unlike 2026-11-24 this is the staff/site mapping code, not
  `DeniedAccess`: the key and site are valid and the source user is most likely not
  mapped to the site. Nothing local was wrong — the probe's stored values are intact, and the
  server's own client path threw `MindbodyAuthError` ("user token request failed
  (403)…") rather than sending an API-key-only request.
  **Signing the source user in through the web UI restored it**, same as on 2026-11-27:
  the public business launch page (`clients.mindbodyonline.com/launch`) searches site
  `-99` as "API Sandbox Site", its **Select** button redirects to
  `signin.mindbodyonline.com/signin`, and submitting the same source email/password
  lands on the staff location-select page (`ASP/login_sel_loc.asp`). The credentials are
  the sandbox item's own — the `MINDBODY_SOURCE_*` refs resolve to the **Mindbody
  Sandbox** 1Password item (vault `MindbodyMCP Sandbox`), the site pin is `-99`, and the
  resulting session is titled "API Sandbox Site"; the production item lives in a
  different vault and is not reachable with the sandbox token. The next probe
  pass answered `POST /usertoken/issue -> 200`, `GET /client/clientcompleteinfo` ok and
  the by-name client search ok, with 4,466 clients. So the credentials were never the
  problem: a web sign-in with the same values restored issuance. Cause remains unproven —
  Mindbody probably lazily re-attaches the staff/site mapping on web login, but nothing
  documents it. Sign-in is proven for this code (`StaffMemberNotFound`) only; the
  2026-11-24 `DeniedAccess` cleared through credential rotation, so a `DeniedAccess`
  that survives a sign-in goes to rotation or a report to Mindbody. Workaround when it
  recurs: sign the source user in at
  `clients.mindbodyonline.com/launch` (site `-99`), then re-run
  `scripts/mb-auth-check.sh`. Never work around it by dropping the token —
  API-key-only reads answer a different data set (see `tests/auth-fail-closed.test.ts`).
  The generic sandbox logins in Mindbody's API FAQ answer `403 DeniedAccess` instead,
  so they are not substitutes for the source user. The flow is scripted as
  `bun run mb:web-login` (`scripts/mb-web-login.ts`) so the credentials stay in the
  `op run` child environment; see docs/LOCAL_DEV.md, "Recovering a refused user token".
- **The same refusal returned on 2026-12-11** (`403`, "Staff user was not found for this
  site") and cleared the same way — a plain staff sign-in, no password reset and no lockout
  message. This time the entrance was `clients.mindbodyonline.com/classic/home?studioid=-99`
  → **Staff sign-in**, which redirects to `signin.mindbodyonline.com` with `subscriberId=-99`
  and `staff=true`; the consumer "Sign In" on that page authorizes with `staff=False` and
  cannot sign a source account in. After the sign-in, `getSites` returned site `-99` (API
  Sandbox Site, 3 locations, USD, America/Los_Angeles) and `getPrograms` returned data
  through a local HTTP client. The site's own home page no longer publishes credentials; it
  points at the Developer Portal's Account → API Credentials, so a public-credentials
  shortcut does not exist.

Read every `LIVE …` block a run prints, not just the pass/fail tally: the
`LIVE E2E INCOMPLETE` summary names any test that returned early.

## Dry-run probes for booking and cancellation

`test: true` is now exposed on `addClientToClass`, `addAppointment` and
`cancelAppointments`. The tier contains three new probes, each of which reads
back the state it claims did not change:

- `addClientToClass test: true validates a booking without saving a visit` —
  picks a future class with space, sends `Test: true`, then checks the client
  schedule for a visit in that class. Class bookings were already observed on
  `-99` (2026-11-17), so this probe is a re-check, not new evidence. No class refusal
  has been seen that the class listing could not predict, so
  `CLASS_BOOKING_REFUSALS_TO_SKIP_PAST` (the refusals the resolver tests move
  past to the next class) is empty; add a pattern only after a run shows one.
- `addAppointment test: true validates a booking without saving it` — sends
  `Test: true` against the first availability-derived candidate before the real
  booking consumes that slot, then reads the client's appointments back. E-6.
- `cancelAppointments test: true validates a cancellation without saving it` —
  dry-runs a normal cancellation of the run's still-Booked appointment before
  arrival changes it, then re-reads status, times and staff. E-7.

The two existing cancellation-guard probes now also pass `test: true`, so even
a regression of the count or ownership guard would save nothing. ID-producing
chain writes (client, class seat, appointment, sale, contract) remain real: a
dry run there would break the read-backs downstream.

**All three passed on `-99` on 2026-11-27.** The run was filtered with `-t` to
these probes and the tests they depend on: 20 passed, 0 failed, 24 filtered out
(including the comp-paid sale and the contract purchase, so it is not a full-tier
result). Nothing was saved by any dry run. For the appointment probes a real
write later in the run showed the read-back would have caught one; the class
probe had no such control. Earlier that day `POST /usertoken/issue` answered 403
`StaffMemberNotFound`; it issued a token again, with the same values, after a
manual website login with them. The login is not proven to be the cause.
