# 🧘 Mindbody MCP Server

[![CI](https://github.com/ProfitMarkHK/MindbodyMCP/actions/workflows/ci.yml/badge.svg)](https://github.com/ProfitMarkHK/MindbodyMCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![MCP SDK](https://img.shields.io/badge/MCP%20SDK-v1.17.2-blue)](https://github.com/modelcontextprotocol/sdk)

A comprehensive Model Context Protocol (MCP) server that provides AI assistants with complete access to the Mindbody API for fitness and wellness studio management. Perfect for yoga studios, pilates studios, gyms, and wellness centers.

## ✨ Features

- **Tools for every aspect of studio operations**
- **Complete Class Management** - View schedules, book clients, manage waitlists, substitute teachers
- **Client Management** - Add/update clients, track visits, memberships, and balances
- **Sales & Commerce** - Process payments, sell packages, memberships, and retail products
- **Staff Management** - View schedules, manage appointments, track availability
- **Multi-Location Support** - Manage multiple studio locations seamlessly
- **High Performance** - Built on Bun runtime with intelligent caching
- **Type-Safe** - Full TypeScript support with comprehensive types
- **Multiple Transports** - STDIO for local development, SSE for self-hosted production, Streamable HTTP for managed hosting

## 🚀 Quick Start

This project is not published to npm under its own name yet. Install it from GitHub.

### Install from GitHub

```bash
# Using bunx
bunx github:ProfitMarkHK/MindbodyMCP

# Or clone and run locally
git clone https://github.com/ProfitMarkHK/MindbodyMCP.git
cd MindbodyMCP
bun install
bun run start
```

The server runs on [Bun](https://bun.sh), which executes the TypeScript source directly: there is no build step. The package's `bin` points at `src/index.ts` (with a `bun` shebang), so `npx` also needs Bun installed. Node.js is supported as an option; see [Using Node.js](#using-nodejs-optional).

## 📋 Prerequisites

- Bun 1.0+ (Node.js 20+ works as an option; see [Using Node.js](#using-nodejs-optional))
- Mindbody API credentials (API Key, Site ID, Source credentials)
- 1Password CLI (`op`) to run this repo's server scripts; see [1Password setup](#1password-setup)
- Claude Desktop or any MCP-compatible client

## ⚙️ Configuration

### 1. Get Mindbody API Credentials

1. Sign up for a [Mindbody Developer Account](https://developers.mindbodyonline.com)
2. Create a new app to get your API credentials
3. Note your Site ID (use -99 for sandbox testing)

### 2. Set Environment Variables

For local MCP use, prefer the SAT launcher with file-based `op://` references;
it needs no secret file. See [Secrets and local 1Password tooling](docs/SECRETS.md).
Hosted production needs no secret file either: the platform injects plain
variables.

Point the four `MINDBODY_*` variables at your 1Password item as `op://` references — in your shell (see [1Password setup](#1password-setup)) or in a gitignored references file such as `.env.op-refs` (the default local + shared setup; with `MINDBODY_CREDENTIAL=oauth` only the API key and site are needed, see below):

```bash
MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field>
MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field>
MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field>
MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field>
```

Those are references, not values. A real credential belongs in no file in this project: not an env file, a compose file or a client config. If you keep a references file, it stays out of version control and is only meaningful in front of `op run --env-file <file>`.

**Without 1Password:** `op run` only injects environment variables, so any mechanism that sets the Mindbody variables works. Put literal values in your MCP client's `env` block or export them in your shell, and launch the server directly instead of through `op run`. Keep literal credentials out of version control; the server also loads a `.env` file from its working directory if one exists.

Everything the server reads beyond the Mindbody credentials is optional and non-secret, and [`.env.example`](.env.example) lists it — dates and timezone behaviour, cache TTL, transport, DNS-rebinding protection and the Cloudflare Access variables. Do not copy that template into `.env` and fill it with credentials.

Read-only mode is on by default, for every site including the sandbox (`-99`), so the server cannot write to Mindbody or to the local pricing map unless you opt in. This is a breaking change: a launch that needs writes must say so. The sandbox launchers (`dev:sandbox`, `launch:sandbox` and the sandbox sidecar) set `MCP_READ_ONLY=false` unless it is already set, so they keep writing on `-99`. `MCP_READ_ONLY=true|1|false|0` (case-insensitive) overrides the default; empty counts as unset, and any other value refuses startup. The flags `--read-only` (alias `--no-writes`) and `--allow-writes` override the environment, cannot be combined, and log one stderr line naming the flag, the incoming `MCP_READ_ONLY` and the resulting mode. Inbound MCP traffic (`POST /mcp`, SSE message POSTs) is unaffected; only write tool calls are refused. `tools/list` marks reads `readOnlyHint: true` and writes `readOnlyHint: false, destructiveHint: true`; the hints are advisory and the server enforces the mode. In read-only mode the server hides and rejects the write tools, and only `GET`, `HEAD` and `OPTIONS` reach Mindbody, plus the internal `POST /usertoken/issue` and `/usertoken/renew`. `launch:prod` always starts read-only, whatever `MCP_READ_ONLY` the shell holds; writing to a production site through it needs `--allow-writes --confirm-prod-writes`, each of which requires the other.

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

Cache entries under either `oauth` combination are keyed by `(site, sub)` from the caller's token, so two Mindbody logins never share cached tool data while site configuration stays shared.

### Dates and timezones

Mindbody takes and returns every date and time as the studio's local time with no UTC offset (for example `2026-10-18T08:00:00`). Send dates and times the same way. The server reads the site's IANA timezone from Mindbody's site record (`GET /site/sites`, cached for 60 minutes), so "today" in default date ranges is the studio's calendar date, not your machine's. `cancelAppointments` compares start times in that zone and refuses to write if the zone cannot be resolved. `MINDBODY_SITE_TIMEZONE` is a fallback for a reachable site record with no usable zone; leave it unset otherwise. It is never used when the site lookup fails (for example a multi-site key with no `MINDBODY_SITE_ID`), and if it disagrees with the record's zone, `cancelAppointments` and `cancelEnrollmentVisits` refuse to write. If `MINDBODY_SITE_ID` is unset or blank, no `SiteId` header is sent.

### 3. Configure Claude Desktop

Add to your Claude Desktop configuration:

**macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`  
**Windows**: open it with **Settings > Developer > Edit Config**; the folder depends on the install, see [docs/SETUP.md](docs/SETUP.md#find-configuration-file)

```json
{
  "mcpServers": {
    "mindbody": {
      "command": "op",
      "args": ["run", "--", "bunx", "github:ProfitMarkHK/MindbodyMCP"],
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

The `env` block holds references, not values: `op run` resolves each one at launch, and without it the server would receive the literal `op://` string. Replace `<vault>`, `<item>` and the field names with your own; see [1Password setup](#1password-setup). For a local clone, replace `"bunx", "github:ProfitMarkHK/MindbodyMCP"` with `"bun", "run", "/path/to/MindbodyMCP/src/index.ts"`.

A server started this way has no terminal for an unlock prompt. [docs/SETUP.md](docs/SETUP.md) Step 5b covers the service-account variant that launches without one.

To give a staff member read-only access in Claude Desktop with their own Mindbody login and no terminal, use the extension: [docs/INSTALL_MAC.md](docs/INSTALL_MAC.md).

## 🛠️ Available Tools

The server provides the tools below, grouped by category:

### 📅 Class Management
- `getClasses` - View all classes with filters
- `getClassDescriptions` - List class types
- `getClassSchedules` - View recurring schedules
- `addClientToClass` - Book clients into classes. `test: true` is a dry run (result has `dryRun: true` and no `visitId`); observed on `-99`
- `removeClientFromClass` - Cancel bookings. Optional `sendEmail` (default `false`) asks Mindbody to email the client, as `cancelAppointments` and `cancelEnrollmentVisits` do. Before writing it reads the class (`GET /class/classes`) and the client's schedule for that day (`GET /client/clientschedule`), and refuses with no POST a class that is not upcoming or has started, a client with no single visit for it, and a waitlisted, signed-in or already late-cancelled visit
- `getWaitlistEntries` - Manage waitlists. **At least one of `classScheduleIds`, `classIds` or `clientIds` is required**: the API rejects a request with none of them. Entries carry no queue position — the endpoint has no such field
- `substituteClassTeacher` - Handle substitutions. Takes the **incoming** teacher's staff id as `substituteTeacherId`; the original teacher is implied by the class. The response shape is unverified against the sandbox (the endpoint has no `Test` flag)
- `getClassVisits` - Attendance and sign-in status for a class. Returns client ids, not client names: the endpoint returns no client object

### 👥 Client Management
- `getClients` - Search and retrieve clients
- `addClient` - Register new clients
- `updateClient` - Update client information
- `getClientVisits` - View attendance history
- `getClientSchedule` - A client's bookings as flat rows, each with a `kind` (`waitlist`, `appointment`, `enrollment` or `class`) and the ids the cancel tools take. Read-only; it does not decide whether a cancellation would be late. Default window: today through 30 days ahead
- `getClientMemberships` - Check active memberships
- `addClientArrival` - Check-in clients
- `getClientAccountBalances` - View account balances
- `getClientContracts` - View contracts
- `getClientFormulaNotes` - Read a client's formula notes, by client and/or appointment (read-only)
- `getClientContactLogs` - Read a client's contact logs (read-only), every page fetched, each row with `createdBy` (staff ID and name)
- `addContactLog` - Add one contact log to a client (`contactMethod`, `text`, `isComplete`); `test: true` is a dry run (result has `dryRun: true` and no `id`; Mindbody does not fill `CreatedBy` on a dry run)
- `deleteContactLog` - Delete one contact log by ID for one client; the log must be found on that client first, otherwise the call is refused and no DELETE is sent
- `getClientPurchases` - A client's purchase history with prices (read-only): price, amount paid, discount, tax, account-payment flag, and the sale's items and payments. Default window: the last 365 days through today in the site timezone; a lone `endDate` starts 365 days before it, and a lone `startDate` runs through today or its own day if later; `saleId` reads one sale back. Sale times are site-local; do not convert them
- `getClientCompleteInfo` - A client's whole wallet in one call: account balance, services, contracts, memberships and arrivals. Optional sandbox-verified parameters: `requiredClientData` (subset of collections), `showActiveOnly` (services that can pay now), `startDate` (include expired purchase history)

### 💰 Sales & Commerce
- `getServices` - View available services. `priority` is the string "High"/"Medium"/"Low" and `taxIncludedAmount` is a money amount, because that is what the API defines
- `resolveCheckoutService` - At checkout, the single-visit service for a stylist's title and a session type, checked against the live catalogue. Needs the local pricing map (see below); any status other than `resolved` means stop and ask
- `getPricingMap` - The local staff title and session-type map, with live staff names. Flags mapped staff no longer on the staff list
- `setStylistTier` - Set or clear one staff member's title. Ungated until RBAC lands
- `getSessionTypePricingOptions` - Single-visit services for a session type, with a suggested title from each service name
- `setSessionTypeService` - Set or clear the service a title books for a session type. The service must be offered for that session type
- `getPackages` - List class packages. A package has no price of its own: `classCount` and `price` are summed from the services it contains
- `getProducts` - Browse retail products. Categories are exposed as ids; the API returns no category names
- `getContracts` - View membership options. **`locationId` is required** — the API answers HTTP 400 without it
- `getCustomPaymentMethods` - List the site's custom payment methods with their ids (needed for a `Custom` payment)
- `getSales` - Read-only sales history (default: month to date, site-local) with a per-sales-rep summary of retail product sales (tips excluded); `productsOnly`, `salesRepIds`, `clientIds` filters; `summaryOnly` returns totals per client instead of every sale; `matchAppointments` adds a best-effort same-day appointment-staff match. Sale times are site-local; do not convert them
- `getSale` - Read one sale by `saleId` and its site-local `date` (YYYY-MM-DD). Both are required and always sent together: `SaleId` alone only searches the API's recent window and returns an empty 200 for an older sale. A wrong id or day is a clear not-found error, not an empty result. Sale time is site-local; do not convert it
- `checkoutShoppingCart` - Process purchases; a `Custom` payment needs `metadata.id` from `getCustomPaymentMethods`; an item can pay for existing appointments via `appointmentIds` (each must belong to `clientId`, or nothing is charged); `test: true` is a dry run that records no sale and, because Mindbody does not check payments in test mode, checks that the payments sum to the cart total itself. `item.metadata` takes only `id` (or `amount` for a `Tip`); other keys are dropped. An item can carry a non-negative `discountAmount` and `appointmentBookingRequests` to book and pay in one call. There is no per-sale price override: the API sells at the catalogue price, so a sale at another price (such as a 0-priced, hourly-billed option) must be made in the Mindbody web app ([details](docs/API.md#no-per-sale-price-override))
- `purchaseContract` - Sell memberships; needs `useAccountCredit: true` to be accepted, and has no dry run — it always creates a real contract with an AutoPay schedule

### 🏢 Site & Locations
- `getSites` - Get business information for the configured site. Optional `siteId`. With a multi-site API key and no default or explicit site, it returns `availableSites` instead of guessing
- `getLocations` - List all locations
- `getPrograms` - View programs offered
- `getResources` - Manage resources. Only the documented filters are sent (`locationIds`, `programIds`, `resourceIds`, `scheduleTypes`, `includeInactive`); the endpoint has no session-type or date filter
- `getSessionTypes` - List session types
- `getStaff` - View all staff members. `sessionTypeId` and `locationId` are **single** ids — the API has no plural form — and only narrow when `startDateTime` is also given
- `getSignedInStaff` - Report the staff identity behind the current Mindbody credential (read-only): the login email from `/connect/userinfo`, matched case-insensitively against the cached staff list. Returns the staff ID, name, email, site and user type only when exactly one staff member matches; user type comes from the bearer token and is omitted when it is not a decodable JWT; with none or several it returns the match count and a reason, never a guess. It never returns another staff member's details. In shared mode, Mindbody accepting a v6 `/usertoken/issue` token at `/connect/userinfo` is unverified (only OAuth access tokens were measured); the hosted rollout (#170) checks it
- `getTeacherSchedule` - Teacher schedules
- `getActivationCode` - Get the site activation code

### 📆 Appointments
- `getStaffAppointments` - View appointments; filter by staff (optional), location, date range, appointment IDs or a single client; `summaryOnly` returns counts per staff member and status. Session-type and location **names** are resolved from the cached site catalogue; the client name, email and phone are not returned by this endpoint, so only `clientId` is available
- `addAppointment` - Book appointments. Returns `sessionTypeId`/`locationId` rather than names — the response carries ids, not objects. `test: true` is a dry run (result has `dryRun: true` and no `appointment`; refused with `sendEmail` or `applyPayment`). Observed on `-99` (E-6)
- `updateAppointment` - Reschedule (new `startDateTime`), change staff, notes or session type (`sessionTypeId`, on Booked, Confirmed, Requested or Arrived appointments only), or apply an `execute` status: confirm, unconfirm, arrive, unarrive, complete. `test: true` is a dry run (sent as `Test`, same guards, result has `dryRun: true`). It cannot cancel. Requires `clientId`: ownership, status and timing are verified before anything is written. Which writes each status accepts is one table ("Appointment status table" in [docs/API.md](docs/API.md)); `None` and unknown statuses are refused (see [docs/TOOLS.md](docs/TOOLS.md#updateappointment)).
- `cancelAppointments` - Cancel 1 to 3 future appointments for one client, with guards (below). `test: true` is a dry run (result has `dryRun: true` and an empty `cancelled` list; refused with `lateCancel` or `sendEmail`). Observed on `-99` (E-7)
- `cancelClientBooking` - Cancel one booking (appointment, enrollment session or drop-in class) found by `classId`, `appointmentId`, `visitId` or `startDateTime`, choosing late or normal from `MINDBODY_LATE_CANCEL_WINDOW_HOURS`. The write goes through the guarded tool for the booking's kind, is never retried, and returns a receipt with the exact request body. `observeBalance: true` adds `impact`: the paying service's remaining count and the account balance, read before and after, reported as observed, never as a fee
- `getBookableItems` - Find available slots
- `getActiveSessionTimes` - List the active session start times per session type (the business-hours increments a session can start on). This is not bookable availability; use `getBookableItems` for that. The endpoint documents no day-of-week filter, so there is no `days` parameter
- `getScheduleItems` - View schedules. Returns three lists — `appointments`, `availabilities` and `unavailabilities` — because the API keeps them separate

**Cancelling appointments:** `cancelAppointments` takes a `clientId`, 1 to 3 `appointmentIds` (no duplicates), and optional `lateCancel` and `sendEmail` (both default to false). `lateCancel: true` is refused unless a late-cancel window applies (the Mindbody API does not expose the site's late-cancel windows), and then only for appointments starting within that many hours. The window is the first matching rule in `MINDBODY_LATE_CANCEL_WINDOW_RULES` (per service, program or session type), else `MINDBODY_LATE_CANCEL_WINDOW_HOURS`; see [Late-cancel windows](docs/CONFIGURATION.md#late-cancel-windows). Before anything is cancelled, every appointment must belong to that client, start in the future, and have a status of Booked, Confirmed or Requested (Cancelled, LateCancelled, Completed, NoShow, Arrived, None and unknown statuses are refused; see the status table in [docs/API.md](docs/API.md)). If any appointment fails a check, none are cancelled and the response's `rejected` list gives the reasons. `test: true` sends the spec-defined `Test` flag with `Execute: cancel`: every guard still runs, Mindbody validates the cancellation, nothing is saved, and the result carries `dryRun: true` with an empty `cancelled` list. A dry run is refused with `lateCancel` or `sendEmail`, which would forfeit a service or email a client if `Test` were ignored. The full parameter reference is in [docs/TOOLS.md](docs/TOOLS.md).

### 🎓 Enrollments
- `getEnrollments` - List courses/workshops/series (class schedules whose program is an Enrollment program); the `id` is what `addClientToEnrollment` takes
- `addClientToEnrollment` - Book one client into one enrollment: the whole thing, from a date on (`enrollDateForward`), or selected sessions (`enrollOpenDates`)
- `getClientEnrollments` - A client's enrollments with their sessions, grouped by enrollment. Visits are resolved to classes and kept only when the class belongs to an Enrollment program, so drop-ins and appointments are excluded. Default window: today through 365 days ahead
- `cancelEnrollmentVisits` - Cancel up to 3 future enrollment sessions for one client by visit ID, with ownership, future-only and status guards; all-or-nothing. There is no move operation: cancel, then add again. Details in [docs/TOOLS.md](docs/TOOLS.md)

## 💬 Example Usage in Claude

Once configured, you can ask Claude:

```
"Show me today's yoga classes"
"Book Sarah Johnson into the 6pm Vinyasa class"
"Who's on the waitlist for tomorrow's Hot Yoga?"
"Add a new client named Jennifer Wilson"
"What's Michael's attendance this month?"
"Process a 10-class package purchase for Amy"
"Find a substitute for Maria's Thursday class"
```

## 🏗️ Development

### Local Development

```bash
# Clone the repository
git clone https://github.com/ProfitMarkHK/MindbodyMCP.git
cd MindbodyMCP

# Install dependencies
bun install

# If you cloned with --no-scripts, install the pre-commit quality gate by hand:
git config core.hooksPath .githooks

# Run in development mode
bun run dev

# Run tests
bun run test

# Type-check and compile to dist/ (not needed to run; used for the Node.js option and npm releases)
bun run build
```

### Using Node.js (optional)

Bun is the default runtime, and installing does not build `dist/`. To run on Node.js instead, compile once and run the output:

```bash
npm install
npm run node:build        # tsc -> dist/
node dist/index.js        # add --transport sse|http for the hosted transports
```

`npm run node:start`, `node:start:sse`, `node:start:http` and `node:dev*` (via `tsx`, no build) wrap these with the 1Password CLI like the Bun scripts. Node 20 and 22 are built and smoke-tested in CI.

Point your MCP client at the compiled entry point:

```json
{
  "mcpServers": {
    "mindbody": {
      "command": "node",
      "args": ["/full/path/to/MindbodyMCP/dist/index.js"],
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

Use literal values instead of `op://` references if you do not use 1Password, and run the server through `op run` only when the `env` block holds references. To run the TypeScript source without building, use `tsx`: `"command": "npx", "args": ["tsx", "/full/path/to/MindbodyMCP/src/index.ts"]`.

### 1Password setup

The `dev`, `dev:sse`, `dev:http`, `start`, `start:sse`, `start:http`, `start:prod` and `node:*` server scripts launch through the 1Password CLI. They read the Mindbody credentials from 1Password at launch, so no secret is stored in this repository and no env file is required. If you keep one, it may hold `op://` references only. **These scripts use production credentials.** The build, test and lint scripts don't read credentials.

1. Install the 1Password CLI (`op`) and turn on its desktop app integration.
2. Set four environment variables to references to your item's fields, not the values — in your shell, or in a gitignored references file passed to `op run --env-file`. Use your own vault and item:

```bash
MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field>
MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field>
MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field>
MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field>
```

3. Run the script as usual, for example `bun run dev`. `op run` resolves each reference and passes it to the server as an environment variable.

`bun run dev:sandbox` (and `dev:sandbox:sse`) uses the same four variables, so point them at your sandbox item for that run. The script always pins the site to the sandbox (`-99`) and refuses an incoming `MINDBODY_SITE_ID` that names any other site. Production and sandbox use separate 1Password items, so don't leave the production references in the shell when you run the sandbox scripts. See [docs/SETUP.md](docs/SETUP.md) Step 5b for the Claude Code instances, and [Local sidecar](docs/LOCAL_DEV.md#local-sidecar-dev-only) for the two-profile HTTP sidecar.

For a launcher that keeps the 1Password **service account token (SAT)** in the OS credential store and reads `op://` refs from a file, use `bun run launch:sandbox` / `bun run launch:prod`. Both profiles read `~/.config/mindbody/<profile>.env` when it exists; `MINDBODY_OP_REF_FILE` overrides the path. Hosted deployments use `bun run start:platform` with plain injected `MINDBODY_*` variables — no `op` in production. Full setup, MCP client config and rotation: [docs/SECRETS.md](docs/SECRETS.md).

### Project Structure

```
MindbodyMCP/
├── src/
│   ├── index.ts           # Main server entry point
│   ├── api/               # API client and auth
│   ├── tools/             # Tool implementations
│   ├── types/             # TypeScript types
│   ├── cache/             # Caching layer
│   └── utils/             # Utility functions
├── tests/                 # Test files
├── .github/workflows/     # CI/CD pipelines
├── docs/                  # Documentation; docs/TOOLS.md is the tool reference
└── AGENTS.md              # Guide for AI coding agents
```

## 🌐 Remote Deployment (SSE and Streamable HTTP)

The server supports two remote transports: SSE (Server-Sent Events) for self-hosted deployment, and Streamable HTTP for managed hosting such as Railway. Both are additions to the default STDIO transport; neither replaces the other.

### SSE transport

**Client authentication.** Every SSE tool call runs with the server's Mindbody credentials, so the SSE transport requires a shared bearer token, `MCP_AUTH_TOKEN`. Clients send `Authorization: Bearer <token>` on every request except `GET /health`; anything else gets `401`. When the server binds to anything other than `127.0.0.1`, `::1` or `localhost` (the default host is `0.0.0.0`), it refuses to start without the token. On loopback the token may be left unset for local development, with a warning. STDIO needs no token.

```bash
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
```

#### Quick Start with SSE

The `start:sse` script reads production credentials through 1Password; see [1Password setup](#1password-setup).

```bash
# Start with SSE transport
bun run start:sse

# Or with environment variable
MCP_TRANSPORT=sse bun start

# With custom port
bun run src/index.ts --transport sse --port 8080
```

#### Docker Deployment

Building the image is supported; running it with real credentials is not. `docker run -e` and Compose `environment:` store resolved values in the container configuration (`docker inspect`), even when `op run` supplies them. The image also refuses to start with SSE. To host it, use [Railway](docs/RAILWAY.md), which keeps values in a platform secret store and serves Streamable HTTP at `/mcp`, not SSE.

#### Production Configuration

Configure via environment variables:
- `MCP_TRANSPORT=sse` - Enable SSE transport
- `MCP_AUTH_TOKEN` - Bearer token clients must send. Required unless `MCP_HOST` is loopback
- `MCP_PORT=3000` - Server port
- `MCP_HOST=0.0.0.0` - Server host
- `MCP_ALLOWED_HOSTS=mcp.yourdomain.com` - Comma-separated `Host` values accepted (DNS-rebinding protection, on by default). Unset means loopback only, so set it whenever remote clients connect
- `MCP_ALLOWED_ORIGINS=https://app.yourdomain.com` - Comma-separated `Origin` values accepted. Unset means Origin is not checked; requests without an Origin always pass
- `MCP_CORS_ORIGIN=https://app.yourdomain.com` - Sent as `Access-Control-Allow-Origin`: one origin or `*` (default). Tells browsers who may read responses; refuses nothing on the server
- `MCP_DNS_REBINDING_PROTECTION=false` - Turns the Host/Origin check off (opt-out; the bearer token still applies)
- `MCP_SSL_CERT=/path/to/cert.pem` - SSL certificate (optional)
- `MCP_SSL_KEY=/path/to/key.pem` - SSL private key (optional)

The bearer token is checked first: a request without it gets `401` before the Host/Origin check, which answers `403`. The server sends no `Access-Control-Allow-Credentials` header, because it authenticates with the `Authorization` header and reads no cookies. See [Host, Origin and CORS](docs/SSE_DEPLOYMENT.md#host-origin-and-cors).

#### SSE Endpoints

- `/health` - Health check endpoint (no token needed)
- `/info` - Server information (token required)
- `/sse` - SSE event stream for MCP communication (token required)

For detailed deployment instructions, see [SSE Deployment Guide](docs/SSE_DEPLOYMENT.md).

### Streamable HTTP transport

For managed hosting, `--transport http` serves the SDK's stateless Streamable HTTP transport at `/mcp` plus `/health`. Being stateless it has no session to route and sends nothing while idle, which is what lets a host scale the service to zero.

**Authentication is a Cloudflare Access JWT, not a bearer token.** The server refuses to start without `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`; Cloudflare performs the Google Workspace sign-in and the MCP OAuth flow, and the server verifies the forwarded `Cf-Access-Jwt-Assertion` header (RS256, issuer, audience and expiry). On a hosted server (remote + oauth, which the Docker image sets) each caller then signs in to Mindbody at `/oauth/start` with their own staff login, and their tool calls run with that login's permissions. `MCP_ALLOW_UNAUTHENTICATED=true` serves unauthenticated on a loopback host only.

```bash
# Local, unauthenticated, loopback only
MCP_ALLOW_UNAUTHENTICATED=true bun run src/index.ts --transport http

# Local, authenticated through Cloudflare Access
bun run dev:http
```

Deploying to Railway — including the cost model, the Access setup and the parts that were not verified — is documented in [docs/RAILWAY.md](docs/RAILWAY.md).

## 🧪 Testing

```bash
# Run all tests
bun run test

# Test SSE connection (token resolved from 1Password refs, never typed)
# Add MCP_AUTH_TOKEN=op://<vault>/<item>/<field> to .env.op-refs first
op run --env-file .env.op-refs -- bun run test:sse

# Test specific tool (add --env-file .env.op-refs if the references are in a file)
op run -- bun run test:tool

# Read-only sandbox smoke: credentials, staff token and representative tools;
# writes no Mindbody records and no credential file
op run --env-file .env.op-refs -- ./scripts/beta-smoke.sh --client-id 12345

# Run benchmarks
bun run benchmark

# Type checking
bun run typecheck

# Which docs/openapi.json paths the tools call, grouped by API tag (offline)
bun run spec:coverage
```

`spec:coverage` is informational and exits 0; pass `-- --min <percent>` (or set `SPEC_COVERAGE_MIN`) to make it exit 1 below that share of spec paths. See [docs/quality-gates.md](docs/quality-gates.md).

### Quality gates

```bash
bun run check   # every automated gate: lint, secret scan, spec integrity, tests, typecheck, build
```

The same script runs as a pre-commit hook. `bun install` installs it
automatically (`prepare` sets `git config core.hooksPath .githooks`); if you
cloned with `--no-scripts`, run that command by hand. Every commit then runs the
full suite (~13s warm), including `scripts/secret-scan.sh`, which blocks a commit
that introduces a credential-shaped string and never prints a matched value.
Full checklist: [docs/quality-gates.md](docs/quality-gates.md).

## 📦 Publishing

The release workflow (`.github/workflows/release.yml`) publishes `@profitmarkhk/mindbody-mcp` to npm and GitHub Packages and pushes `ghcr.io/profitmarkhk/mindbody-mcp`. No release has been cut under this name yet.

## 🔒 Security

- API credentials live in 1Password and are resolved at launch; no credential value is stored in an env file, the repo or a client config
- OAuth 2.0 authentication with automatic token refresh
- No credentials are logged or exposed
- Regular security audits via GitHub Actions

## ⚡ Performance

- **Bun Runtime**: 4x faster startup than Node.js
- **Intelligent Caching**: 5-minute cache for dynamic data, 60-minute for static
- **Automatic Retry**: Exponential backoff for failed GET requests; a write (POST) is replayed only once, and only after a 401, because a 401 means nothing was applied
- **Strict Replies**: An HTTP 2xx reply whose body is not valid JSON (HTML, empty, truncated) is an error, never an empty list or a cached result
- **Rate Limiting**: Respects Mindbody's 2000 requests/hour limit

### Pagination

Every Mindbody GET that accepts `Limit`/`Offset` in the API spec is read through `fetchAllPages` (`src/api/client.ts`). It asks for 200 rows per page (`DEFAULT_PAGE_SIZE`), advances `Offset` by the rows actually received, and, when the server reports `TotalResults`, keeps going until that many rows are collected. It never returns a silently truncated list: it throws after 100 pages (`MAX_PAGES`), or when the server ignores `Offset` and repeats a page.

Quality gate 13 enforces this with the type checker: the client's paths are typed from the spec (`src/api/specPaths.ts`), so a paginated endpoint called with a single GET, a path the spec does not define, or a path built from a plain string does not compile. `tests/pagination-gate.test.ts` (run by `bun run check`) checks the enforcement is in place. There is no allowlist. See [docs/quality-gates.md](docs/quality-gates.md).

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit your changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- [Mindbody API](https://developers.mindbodyonline.com) for providing comprehensive fitness studio APIs
- [Anthropic MCP SDK](https://github.com/modelcontextprotocol/sdk) for the Model Context Protocol
- [Bun](https://bun.sh) for the blazing fast JavaScript runtime
- [vespo92/MindbodyMCP](https://github.com/vespo92/MindbodyMCP), the project this one was forked from and has since diverged from

## 📞 Support

- **Issues**: [GitHub Issues](https://github.com/ProfitMarkHK/MindbodyMCP/issues)
- **Security reports**: see [SECURITY.md](SECURITY.md)

## 🚀 Roadmap

- [ ] Webhook support for real-time updates
- [ ] Advanced reporting and analytics tools
- [ ] Multi-site synchronization
- [ ] AI-powered recommendations
- [ ] Mobile app integration
- [ ] GraphQL API layer

---

<div align="center">
  Made with ❤️ for yoga studios and wellness centers worldwide
</div>