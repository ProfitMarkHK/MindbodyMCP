# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Breaking Changes
- `MINDBODY_AUTH_MODE` is replaced by two settings (#192): `MINDBODY_DEPLOYMENT` (`local`, the default, or `remote`) and `MINDBODY_CREDENTIAL` (`shared`, the default, or `oauth`). Only local + shared, local + oauth and remote + oauth are allowed; any other combination or value refuses startup. A set `MINDBODY_AUTH_MODE` refuses startup and names the new settings (`per-user` becomes remote + oauth). Remote requires `http` behind Cloudflare Access. A local server serves `http` only on a loopback host, so an internet-facing `http` server with the shared login no longer starts. The Docker image sets remote + oauth.
- Read-only mode is on by default for every site, sandbox and production alike. While it is on, write tools are hidden from `tools/list` and refused on `tools/call` (including `test` dry runs) before any tool code runs, and only `GET`, `HEAD` and `OPTIONS` reach Mindbody, plus the auth POSTs `/usertoken/issue`, `/usertoken/renew` and `/connect/token`. A deployment that writes must now opt in: set `MCP_READ_ONLY=false` or pass `--allow-writes`; `--read-only` (alias `--no-writes`) forces it on, and a flag wins over the variable. `MCP_READ_ONLY` accepts `true`, `1`, `false` or `0` in any case; any other value refuses startup, with or without a flag. The sandbox launchers (`dev:sandbox`, `launch:sandbox`, the sandbox sidecar) set `MCP_READ_ONLY=false` unless it is already set, so sandbox writes work as before. `launch:prod` stays read-only even with `MCP_READ_ONLY=false` in the shell; writes through it need `--allow-writes --confirm-prod-writes`, and `--confirm-prod-writes` is refused on any other profile.
- The SSE transport now requires a bearer token, `MCP_AUTH_TOKEN`, from inbound clients. An SSE server bound to anything other than `127.0.0.1`, `::1` or `localhost` (including the default `0.0.0.0`, the systemd unit, Docker and Kubernetes examples) refuses to start until `MCP_AUTH_TOKEN` is set, and its clients must send `Authorization: Bearer <token>`. STDIO is unchanged.

### Added
- Claude Desktop extension (#203): `bun run build:extension` packs a read-only server into `build/mindbody-read-only-<version>.mcpb`, which staff install by double-clicking, with no terminal, Bun or 1Password CLI. It is fixed to local + oauth, stdio and read-only. With local + oauth the server now lists `startMindbodySignIn`, `completeMindbodySignIn` and `signOutOfMindbody`, so a person can sign in from the chat; other modes do not list them. `startMindbodySignIn` opens the default browser itself, because a link clicked in Claude Desktop can open in its built-in browser, where the final address may not be available to copy. `docs/INSTALL_MAC.md` is the install guide. The local sign-in docs now use `op run --no-masking`, because the default masking breaks the printed link.
- Local single-user OAuth (#192): with `MINDBODY_DEPLOYMENT=local` and `MINDBODY_CREDENTIAL=oauth`, a server on stdio or loopback http uses one staff member's own Mindbody login and never the shared one. `bun run signin` prints the hybrid sign-in link (`response_mode=fragment`) for a loopback redirect nothing listens on. The user pastes back the address the browser lands on; the command checks it is the registered redirect and verifies the id_token, state and PKCE as hosted sign-in does, then stores the token in the encrypted file store under `~/.mindbody-mcp/tokens`. The store key is generated once into `~/.mindbody-mcp/token-store.key` when `MINDBODY_TOKEN_STORE_KEY` is unset. `bun run signout` removes it. Before sign-in every tool call is refused with the sign-in instruction, and nothing reaches Mindbody.
- Hosted sign-in now uses the hybrid flow, the only one Mindbody's Web OAuth client accepts (`response_type=code` is refused with `unauthorized_client`; #194). `/oauth/start` sends `response_type=code id_token`, `response_mode=form_post` and a fresh nonce; `/oauth/callback` takes the identity provider's form POST (GET answers 405, a non-form body 415, a body over 64 KiB 413) and verifies the `id_token` before the code is exchanged: RS256 signature against Mindbody's JWKS, `iss`, `aud`, `exp`, the nonce and `c_hash`, and afterwards that the access token's `sub` equals the `id_token`'s. Any failure answers 400 naming the check, and nothing is stored. This restores the nonce that #190 removed, now validated. The Cloudflare Access cookie must stay `SameSite=None` (the default) for the cross-site POST.
- The HTTP transport's `[mcp]` log lines now name what was called: `POST /mcp client=<who> tool=<label>` and `request failed client=<who> tool=<label>:`. The label is the tool name for `tools/call`, the JSON-RPC method for anything else (`initialize`, `tools/list`, `ping`, `notifications/initialized`), comma-joined for a batch, `invalid` when the client sent one outside `[A-Za-z0-9_./-]` or over 64 characters (so a name cannot break or forge a log line), and `unknown` when no message was read (malformed JSON, a wrong `Content-Type` or `Accept`, an oversized body) or a `tools/call` has no name. It is read from the transport's own message callback, so the request body is not parsed twice. The `POST /mcp` line keeps the request's start timestamp but is written once the first message is read, or when the request ends if none was. `source=` is not logged: whether `MINDBODY_SOURCE_NAME` may appear in logs is still undecided ([#136](https://github.com/ProfitMarkHK/MindbodyMCP/issues/136)).
- Added `scripts/token-store-admin.ts`, the operator tool for the per-user token store: `--list` prints one line per stored caller with the token's expiry, and an email argument removes that person's record (or only their entry when a record is shared). It reads `MINDBODY_TOKEN_STORE_DIR` and `MINDBODY_TOKEN_STORE_KEY` like the server, never prints a token or refresh token, and refuses a wrong key without changing any file. `docs/RAILWAY.md` now documents removing a person: Cloudflare Access first, then this script. The script ships in the Docker image so `railway ssh` can run it where the volume is mounted.
- Added hosted browser sign-in for `per-user` mode: `/oauth/start` and `/oauth/callback` on the HTTP transport, behind the same Cloudflare Access check as `/mcp`, backed by `src/api/oauthSignIn.ts`. The start route redirects to Mindbody's staff sign-in for `MINDBODY_SITE_ID` with a single-use state bound to the caller's Access email and a PKCE S256 verifier, and no nonce (PKCE and the state protect the flow); the callback exchanges the code with the Web client's ID and secret, requires `UserType` `MindbodyAccountStaff` and the pinned `SubscriberId`, then stores the token keyed by the caller's Access identity with the token's `sub` and the issuing client ID. A refused token stores nothing and deletes the caller's earlier record. Both routes answer 404 in shared mode, and the client ID, secret and redirect URI come from `MINDBODY_OAUTH_CLIENT_ID`, `MINDBODY_OAUTH_CLIENT_SECRET` and `MINDBODY_OAUTH_REDIRECT_URI`.
- Added `MINDBODY_AUTH_MODE` (`shared`, the default, or `per-user`) and the request-scoped caller token store it reads (`src/api/authMode.ts`, `src/api/callerContext.ts`, `src/api/tokenStore.ts`). In `per-user` mode the Mindbody credential comes from a store keyed by the verified Cloudflare Access caller, source credentials are not required or read, and `/usertoken/issue` is never called; `stdio`, `sse`, `MCP_ALLOW_UNAUTHENTICATED` and headless service-token callers are refused. This slice ships the in-memory store and no sign-in, so every tool refuses until a token can be stored.
- Added `EncryptedFileTokenStore` (`src/api/fileTokenStore.ts`), a second `TokenStore` that keeps one AES-256-GCM record per `(site, sub)` in a file under `MINDBODY_TOKEN_STORE_DIR`, keyed by `MINDBODY_TOKEN_STORE_KEY` (base64, 32 bytes), so a sign-in survives App Sleeping, a restart or a deploy. A fresh nonce is used on every write, writes are atomic (temp file then rename), and a record that cannot be decrypted or parsed is removed and read as absent, so a rotated key signs everyone out instead of crashing. Per-user mode requires both settings at startup (the key must decode to 32 bytes and the directory must be writable), and `MINDBODY_OAUTH_CLIENT_ID` is stored in each record: a changed client makes every record miss and is reported as a mass sign-out.
- Cache entries are now keyed by site and by the Mindbody principal whose credential fetched them (`src/cache/scope.ts`, `runWithCacheScope`). Site configuration (site record, locations, session types, class descriptions) is shared across principals of one site through `getSiteWide`/`setSiteWide`; everything else is per principal. With one source-user credential, behaviour is unchanged except that two sites no longer share entries. Each HTTP request and SSE message now runs in its own cache scope; `createHttpServer`'s `cacheScopeFor` picks it from the verified caller and defaults to the shared studio login, so nothing changes until per-user tokens map callers to their own principal. This prepares the cache for per-user OAuth tokens.
- Added `docs/oauth-investigation.md` and the dev-only `scripts/oauth-probe.ts`, which drives Mindbody's OAuth sign-in (PKCE or web client) and tests the resulting token against Public API v6. Finding so far: a consumer token cannot call v6, so per-user access needs a staff sign-in. Run it with `bun run oauth:probe`, which uses the local launcher's new sandbox-only `--run <dev script>` option (`scripts/mcp-launch.ts`, allowlist `DEV_SCRIPTS`) so the 1Password service account token stays out of the probe. The probe reads only its environment and prints no full token, personal claim or record. Gate 13 rule 4 exempts it, like `scripts/mb-auth-check.ts`. `.env.oauth*` is now gitignored. The server is unchanged.
- Added the OAuth probe's attribution test: `--note-client <id>` adds one formula note to a test client with the signed-in staff member's token, reads back the author Mindbody records, and deletes it; `--control` runs the same test with the source-user token. `--note-appointment <id>` ties the note to an appointment, and `--contact-log [--commit]` tests a contact log's `CreatedBy` instead. The launcher's `--run` now works on prod with `--confirm-prod` for scripts on `PROD_DEV_SCRIPTS` (`bun run oauth:probe:prod`). Result on production (2026-12-04): a contact log written with a staff OAuth token is credited to the signed-in staff member; a formula note names the appointment's staff member whoever writes it.
- The OAuth probe can keep its access token in the OS secret store (`--keep-token`), reuse it without signing in again (`--stored`) until it expires, and delete it (`--forget-token`). `scripts/op-sat.ts` now builds store commands for any slot (`secretStoreCommand`); the SAT's commands are unchanged.
- Added `scripts/worktree-setup.sh`. Run it from a new git worktree to copy the local ignored files (`.env.op-refs`, `.env.op-refs.prod`, `.claude/settings.local.json`) from the main checkout, never overwriting one, then run `bun install --frozen-lockfile`. It refuses to copy any file git does not ignore.
- Added `test: true` dry runs to `addClientToClass`, `addAppointment` and `cancelAppointments`, sent as `Test`. Guards still run, no created id is returned, and `sendEmail`, `applyPayment` or `lateCancel` cannot be combined with it where they apply. All three were observed on the sandbox to save nothing (E-6, E-7).
- Added local launchers (`bun run launch:sandbox`, `launch:prod`) that read a 1Password service account token from the OS credential store (`bun run op-sat install <profile>`), resolve `op://` ref files with `op inject` and start the server without the token in its environment. Also added `start:platform` for hosted deployments and a local `seed-platform-secrets` tool for Railway and Azure Key Vault. See `docs/SECRETS.md`.
- Added `cancelClientBooking`, which finds one booking on a client's schedule, chooses a late or normal cancel from `MINDBODY_LATE_CANCEL_WINDOW_HOURS`, and sends the write through `cancelAppointments`, `cancelEnrollmentVisits` or `removeClientFromClass`. A failed write is never retried: the schedule is re-read once to report whether the booking is gone, and the result carries a receipt with the exact request body.
- Added `observeBalance` to `cancelClientBooking`. When it is true, the paying service's `Remaining` and the client's `AccountBalance` are read before and after the cancel and returned as `impact`, with `consumed` and the balance delta. It reports what was observed, never a fee: the API exposes no fee ledger.
- Added a Streamable HTTP transport (`--transport http`, `bun run dev:http`): stateless, serving `/mcp` plus `/health`, authenticated by a Cloudflare Access JWT (`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`) and refusing to start without it. `MCP_ALLOW_UNAUTHENTICATED=true` serves unauthenticated on loopback only. In-flight requests drain for up to 25 s on SIGTERM. The SSE transport is unchanged and still available.
- Added Railway deployment support: `.railway/railway.ts` (Railway Infrastructure as Code: App Sleeping, a `/health` healthcheck and `drainingSeconds: 30`; Railway ignores `railway.json` for new services), a source-only `Dockerfile`, and `docs/RAILWAY.md` covering the cost model, the Cloudflare Access setup and the steps that were not verified.
- Added `scripts/mb-auth-check.ts`, a read-only probe that says which of the four Mindbody credentials is wrong, run through `scripts/mb-auth-check.ps1` or `scripts/mb-auth-check.sh`. It checks the API key and `SiteId` (`/site/activationcode`), the source credentials (`/usertoken/issue`) and, with `--client-id`, whether the issued token unlocks that client's data (a `/client/clients` search by the client's name, through the server's own request path; `/client/clientcompleteinfo` confirms the client is on the site). It exits non-zero on failure, so it can gate a sidecar restart.
- Added `scripts/mcp-sidecar.ps1` and `scripts/mcp-sidecar.sh`, which run the server as a loopback Streamable HTTP sidecar outside any agent harness: sandbox by default, `prod` on request, each profile reading its own `op://` references file (`.env.op-refs`, `.env.op-refs.prod`). See AGENTS.md, Local sidecar.
- The systemd deployment (`deploy/mindbody-mcp-sse.service`) is marked unsupported: it had no way to receive credentials except a plain-text file.
- Gate 13 rule 6 (no network client in `scripts/`) now covers `*.ps1` as well as `*.sh`, and accepts only the sidecars' own `127.0.0.1` health-poll and URL lines, matched as whole lines. Only `#` is treated as a comment.
- Added `getClientFormulaNotes`, a read-only tool for a client's formula notes, filtered by client and/or appointment.
- Added `getClientCompleteInfo`, which reads a client's account balance, services, contracts, memberships and arrivals in one `/client/clientcompleteinfo` request. The tool set is now 50.
- `getClientCompleteInfo` now exposes the parameters a sandbox probe verified (evidence in `docs/mindbody-spec-discrepancies.md` F-3): `requiredClientData` (validated to `Services`/`Contracts`/`Memberships`/`ArrivalPrograms`, the only values the API accepts — anything else is silently ignored with HTTP 200), `showActiveOnly` (narrows services to the rows that can pay now), and `startDate` (includes services *expiring* on or after the date — the observed semantics; the spec claims purchase date, and the default window silently drops expired purchases). Recorded as deviations F-3a/F-3b in ADR 0001 (F-3 in `docs/API.md`).
- Recorded the issue #36 `GET /sale/sales` `TotalResults` mismatch as deviation D-12 in `docs/API.md`, ADR 0001 and the discrepancies doc. The call site keeps the `SANDBOX-OBSERVED` marker and notes the confirmation on production; the remaining work is vendor outreach, not code.
- Documented that the `authorization` staff usertoken is not optional in practice: `GET /client/clients` silently returns an empty 200 without it (4,465 rows with it), while `/client/clientcompleteinfo` works with the API key alone. Captured in `AGENTS.md` (defect class 4), `docs/API.md` (Authentication) and the discrepancies doc (F-2).
- Brought the tool set from 38 to 41 with `getClassVisits` (attendance for a single class), `cancelAppointments` and `cancelEnrollmentVisits`.
- Added dependency injection for the API client and cache in every tool, so tests run without the global client.
- Added an OpenAPI-validated stub client for tool tests, so test requests are checked against the Mindbody v6 spec.
- Added cached lookups that resolve location and session type IDs to names.
- Added a `spec:update` script to track changes to the Mindbody OpenAPI spec, and an offline check that the committed spec matches its lock.
- Added a quality-gate runner (`scripts/check-gates.sh`) and a pre-commit hook that runs every gate.
- Added agent guidance: `AGENTS.md` as the canonical guide, role definitions for Claude Code and OpenCode, and the ponytail plugin configuration.

### Changed
- On macOS, `scripts/op-sat.ts install` (and the OAuth probe's token store) now saves through `security -i` instead of a Swift script, so it no longer needs the Xcode Command Line Tools. Secrets that `security -i` would truncate or split are refused before anything is stored. On every platform, `op-sat.ts install` reads the token back and fails if it differs.
- The sidecar (`scripts/mcp-sidecar.sh`) now reads its refs from `~/.config/mindbody/sandbox.env` and `~/.config/mindbody/prod.env`, the files `launch:sandbox` and `launch:prod` already read, instead of `.env.op-refs` and `.env.op-refs.prod` in the repo root. One copy serves every worktree. Move an existing file once (`mv .env.op-refs ~/.config/mindbody/sandbox.env`); until then the sidecar stops with a missing-refs message. `MINDBODY_OP_REF_FILE` overrides the path, as it does for the launchers.
- The project is Bun-first: Bun runs `src/` directly and `bin` points at `src/index.ts` (it already has a `bun` shebang). Installing no longer compiles `dist/` (`prepare` now only sets the git hooks path). Node.js remains an option through `npm run node:build` and the `node:*` scripts, and CI still builds and smoke-tests Node 18, 20 and 22. The Docker image, systemd unit and Kubernetes example run `bun src/index.ts`. Removed the stale `package.node.json` and `switch.bat` runtime switcher; `package.json` already carries both sets of scripts.
- `MCP_TRANSPORT` is now honoured. It was declared in `.env.example` and read by `parseArgs`, but the check `if (!transport && process.env.MCP_TRANSPORT)` could never fire because `transport` was always set, so the variable was silently ignored. `PORT` is now read for the HTTP transport when `MCP_PORT` is unset (Railway injects it).
- The project is now standalone: it has left the `vespo92/MindbodyMCP` fork network and lives at `ProfitMarkHK/MindbodyMCP`. The npm package is renamed `@profitmarkhk/mindbody-mcp` (the command stays `mindbody-mcp`), and the release workflow publishes to the ProfitMarkHK npm scope, GitHub Packages and `ghcr.io/profitmarkhk`. Entries for 2.0.2 and earlier describe upstream releases.
- `getClients` accepts any number of `clientIds`. Production Mindbody refuses more than 20 `ClientIds` per `GET /client/clients` (`InvalidParameter`), so the IDs are sent in sequential batches of 20 and the results merged, de-duplicated by client ID; if any batch fails the whole call fails. Client-name lookups batch the same way.
- List reads now page through every result: each Mindbody list GET is fetched 200 rows at a time until the server's total is reached, instead of returning only the first page.
- All dates and times use the studio's own timezone, read from the site record. `MINDBODY_SITE_TIMEZONE` is used only when the site record has no usable zone, and write operations refuse it when it disagrees with the record.
- The `SiteId` header is no longer sent when `MINDBODY_SITE_ID` is unset.
- Late cancellations are refused unless `MINDBODY_LATE_CANCEL_WINDOW_HOURS` is set, and then apply only to appointments, enrollment sessions and class bookings starting within that many hours. The example configuration sets 24 hours.
- `getContracts` requires `locationId`, because the API rejects requests without it.
- `purchaseContract` sends `useAccountCredit` and reads the flat response the sandbox returns, matching observed sandbox behaviour (ADR 0001).
- `getBookableItems` returns availability windows rather than bookable slots; book only at a start time from `getActiveSessionTimes`.
- The pagination gate (Gate 13) uses the TypeScript compiler to find paginated reads, with a minimum count per source root.
- CI fails the build on type, test, build and audit errors, and the release workflow runs a shared preflight before publishing.
- Replaced relaxed types across the server and tests: `catch (error: any)` now uses `unknown`-narrowing through `errorMessage()` helpers, and `Record<string, any>` / `CacheEntry<any>` / `post(…data?: any)` are `unknown`-typed.
- Typed the client domain against the OpenAPI spec: `fetchAllPages<any>` and ad-hoc `(row: any)` mappers are now spec-derived types (`Client`, `Visit`, `ClientMembership`, `ClientContract`, and the POST response wrappers).

### Fixed
- `removeClientFromClass` now checks the booking before it writes, for late and normal cancels alike (#102). A normal cancel used to send `POST /class/removeclientfromclass` with no read at all, and a late one looked up only the class. Both now resolve the site timezone, read the class (`GET /class/classes`) and the client's schedule for that day (`GET /client/clientschedule`), and refuse with no POST a class that is not upcoming or has started, a client with no single visit for it, and a visit that is waitlisted, signed in or already late-cancelled; a failed read refuses too. The POST body for a booked, future seat is unchanged. Seat state is now decided by one function, `seatState` (`src/tools/seatState.ts`), used by `removeClientFromClass`, `cancelEnrollmentVisits` and `cancelClientBooking`; `getClientSchedule` rows gain a `state` field.
- Appointment writes are now decided by one status table (`src/tools/appointmentStatus.ts`, "Appointment status table" in `docs/API.md`) used by `updateAppointment`, `cancelAppointments` and `cancelClientBooking`, replacing four deny-lists (#101). `confirm`/`unconfirm` on a `Completed` or `NoShow` appointment are now refused, as the docs already said. An appointment whose status is `None` or outside the spec's enum is refused for every write. `cancelClientBooking` refuses an `Arrived`, `Completed` or `NoShow` appointment before any further read. `Requested` behaves as before.
- `getSales` and `getClientPurchases` reported sale times shifted by the site's UTC offset. Mindbody sends `SaleDateTime` as the site-local date joined to a UTC time of day; both tools now convert the time and keep the date, and fail if the site zone cannot be resolved (D-11, #100). Both tool descriptions now say `saleDateTime` is site-local and must not be converted. The 8-hour shift in #132 was this same defect, fixed by #105; that report came from a sidecar started before the merge, so no conversion change was needed (#132).
- Corrected the authentication documentation: it claimed `src/api/auth.ts` falls back to API-key-only auth and logs `Falling back to API-key-only auth` when `POST /usertoken/issue` fails. No such fallback exists — every request obtains headers through `getAuthHeaders()`, which throws `MindbodyAuthError`, and that string appears in no code path. An empty collection from a tool therefore can never mean "token missing". Fixed in `AGENTS.md` (defect class 4), `docs/API.md` (Authentication), `docs/mindbody-spec-discrepancies.md` (F-2) and `tests/live/README.md`.
- `bun install` no longer fails on Windows. The `prepare` script that installs the pre-commit hook used `>/dev/null 2>&1`, which Bun's Windows shell cannot parse, and under npm on Windows it never set `core.hooksPath`. It is now shell-independent and acts only when the package root has its own `.git`.
- The SSE transport now routes message POSTs. `POST /sse?sessionId=<id>` used to answer `404` and a bare `POST /sse` hung, so no client could complete `initialize`. Each POST now reaches the session that owns the id (`202`), and is refused with `400` (no `sessionId`), `404` (unknown or closed session), `403` (DNS-rebinding check) or `401` (no bearer token). An automated SSE round trip now runs in `bun test`.
- Non-idempotent POST requests are no longer retried. A POST that fails transiently is reported for reconciliation, because the v6 API has no idempotency key. Retries apply only to GET, HEAD and OPTIONS.
- The pager fails loudly instead of truncating a result: it throws on an empty page before the server's total is reached, on a total that contradicts the rows received, and on a server that ignores `Offset`.
- The pager's empty-page check now uses the total from the earlier pages that returned rows. Before, the empty page's own `TotalResults` replaced it, and the sandbox's `/sale/sales` reports `0` there, so on that endpoint the check never fired. Now any walk that reaches an empty page short of an earlier total throws. That includes an endpoint whose `TotalResults` over-counts its rows (D-12) and is read without `ignoreTotalResults`: when the empty page reported `0`, the pager used to return those rows, and now the read fails.
- Corrected how the OAuth token expiry is read. Token authentication was briefly made optional to work around sandbox `DeniedAccess` errors; that was reverted, because an API-key-only call is answered with a different data set. The client now fails closed (`tests/auth-fail-closed.test.ts`).
- `getClassVisits` reads visits from the class in the response and includes the class details.
- `ClientMembership.IconCode` was typed `number`; it is a string on the wire (e.g. `"6"`). Retyped to `string` everywhere, after a live sandbox probe.

### Security
- The SSE transport authenticates inbound clients with `MCP_AUTH_TOKEN` (constant-time compare). Every request except `GET /health` and `OPTIONS` without the token gets `401`, before a session is created and before the DNS-rebinding check. Previously anyone who could reach the port could open sessions with the server's Mindbody credentials (#40).
- `updateAppointment` and `cancelAppointments` verify that the appointment belongs to the given client and that its status allows the change, before anything is written.
- `checkoutShoppingCart` verifies that every `appointmentIds` entry belongs to the client, and refuses the whole checkout if any does not.
- Arrived appointments cannot be cancelled.

## [2.0.2] - 2025-09-10

### Fixed
- Class, appointment, enrollment and teacher-schedule reads use optional chaining on `ClassDescription`, `Staff` and `Location`, and fall back to `FirstName LastName` when a staff name is absent, so a payload without the nested object renders empty instead of throwing.
- Removed the `Staff.DisplayName` fallback added in 2.0.1; the property is not in the v6 spec.

## [2.0.1] - 2025-09-09

### Added
- SSE transport alongside STDIO, with `--transport`, `--port`, `--host`, `--ssl-cert` and `--ssl-key` flags and their `MCP_*` environment fallbacks. The HTTP server exposes `/sse`, `/health` and `/info`, supports HTTPS when a certificate and key are supplied, and handles CORS preflight requests.
- Docker Compose, Kubernetes, systemd and nginx deployment assets, plus `docs/SSE_DEPLOYMENT.md`.
- `SECURITY.md` and Dependabot configuration.

### Fixed
- `getStaffAppointments` no longer throws when the API returns flat `StaffId`, `SessionTypeId`, `LocationId` or `ClientId` instead of nested objects.

## [2.0.0] - 2025-08-13

### Added
- 37 new MCP tools, 38 in total with `getTeacherSchedule`:
  - classes: `getClasses`, `getClassDescriptions`, `getClassSchedules`, `addClientToClass`, `removeClientFromClass`, `getWaitlistEntries`, `substituteClassTeacher`
  - clients: `getClients`, `addClient`, `updateClient`, `getClientVisits`, `getClientMemberships`, `addClientArrival`, `getClientAccountBalances`, `getClientContracts`
  - sales: `getServices`, `getPackages`, `getProducts`, `getContracts`, `checkoutShoppingCart`, `purchaseContract`
  - site: `getSites`, `getLocations`, `getPrograms`, `getResources`, `getSessionTypes`, `getActivationCode`
  - appointments: `getStaffAppointments`, `addAppointment`, `updateAppointment`, `getBookableItems`, `getActiveSessionTimes`, `getScheduleItems`
  - enrollments: `getEnrollments`, `addClientToEnrollment`, `getClientEnrollments`
  - staff: `getStaff`
- GitHub Actions CI and release workflows, a multi-stage `Dockerfile`, and npm, GitHub Packages, Bun executable and Docker distribution.
- Rewritten `README.md`, `Claude.md` and the API, architecture, quick-start and setup guides.

### Changed
- Renamed the npm package to `@vespo92/mindbody-mcp`; the command name stays `mindbody-mcp`.
- The API client merges auth headers in place in its request and 401-retry interceptors instead of replacing `config.headers`.

## [1.0.0] - 2024-12-19

### Added
- Initial release of Mindbody MCP Server
- `getTeacherSchedule` tool for querying teacher schedules
- OAuth 2.0 authentication with automatic token refresh
- Intelligent caching system (5-min for classes, 60-min for teachers)
- Automatic retry logic with exponential backoff
- Support for both Bun and Node.js runtimes
- Comprehensive TypeScript types for Mindbody API
- Environment-based configuration
- Performance benchmarking tools
- Developer documentation and setup guides

### Security
- Secure credential management via environment variables
- Token caching to minimize authentication requests
- Input validation on all user inputs

### Performance
- 4x faster startup with Bun runtime
- Efficient caching to respect API rate limits
- Optimized API client with connection pooling

[Unreleased]: https://github.com/ProfitMarkHK/MindbodyMCP/commits/master
[2.0.2]: https://github.com/vespo92/MindbodyMCP/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/vespo92/MindbodyMCP/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/vespo92/MindbodyMCP/compare/2b75b9e...v2.0.0
[1.0.0]: https://github.com/vespo92/MindbodyMCP/commit/2b75b9e
