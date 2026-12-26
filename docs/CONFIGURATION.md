# Configuration

How credentials are resolved and stored is in [SECRETS.md](SECRETS.md). Whose Mindbody login the server
uses, and how staff sign in, is in [AUTH.md](AUTH.md).

## Required Environment Variables

Set them as 1Password references — in the shell, or in a gitignored references file passed to `op run --env-file` — never as values. With the default local + shared setup all four are required; with `MINDBODY_CREDENTIAL=oauth` only the API key and site are (see "Deployment and credential"):
```
MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field>
MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field>
MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field>
MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field>
```

## Optional Settings
```
MINDBODY_API_URL=https://api.mindbodyonline.com/public/v6
MCP_SERVER_NAME=mindbody-mcp
# MCP_SERVER_VERSION=  # Overrides the version the server reports; unset or empty = the version in package.json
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

## Read-only mode
Write tools are hidden and rejected, and only `GET`, `HEAD` and `OPTIONS` reach Mindbody (plus the internal `POST /usertoken/issue` and `/usertoken/renew`), when read-only mode is active. It is on by default for every site, sandbox included; the sandbox launchers (`dev:sandbox`, `launch:sandbox`, sandbox sidecar) set `MCP_READ_ONLY=false` unless it is already set. A direct `tools/call` to a write tool returns an error naming `MCP_READ_ONLY` and the tool before any tool code, request, cache change or pricing-map write, `test` dry runs included. Reads are unchanged. `MCP_READ_ONLY` accepts `true`/`1`/`false`/`0` case-insensitively; any other value refuses startup. `--read-only` (alias `--no-writes`) and `--allow-writes` override it. A flag override logs one stderr line naming the flag, the incoming value and the result. `launch:prod` is read-only even with `MCP_READ_ONLY=false` in the shell; writes need `--allow-writes --confirm-prod-writes`.

## Late-cancel windows
The v6 API does not expose a site's late-cancel windows, so the operator states them. `MINDBODY_LATE_CANCEL_WINDOW_HOURS` is the default. `MINDBODY_LATE_CANCEL_WINDOW_RULES` is an optional JSON array checked first, in order; first match wins.
- A rule is `{ serviceId?, programId?, sessionTypeId?, hours }`: at least one id, every named id must match, ids positive integers, `hours` positive. Unknown keys are errors.
- `serviceId` is the pricing option (`Visit.ProductId`), not the client's purchase (`Visit.ServiceId`). Appointments carry no pricing-option id, so their rules key on `programId`/`sessionTypeId`.
- Fail closed: a rule that names an id the booking does not reveal refuses rather than being skipped; no match and no default refuses; malformed rules refuse every `lateCancel: true` before any lookup, naming the entry. A `MINDBODY_LATE_CANCEL_WINDOW_HOURS` that is not a positive number (`24h`, `0`) refuses the same way and is not treated as unset. In `cancelClientBooking` both also refuse an omitted `lateCancel`. `lateCancel: false` is never affected.
- With no rules set, behaviour and messages are exactly the single-window ones. Refusals and `cancelClientBooking`'s `decision.windowSource` name the rule that applied. Details: `docs/API.md`, "Per-service windows". Code: `src/utils/lateCancel.ts`.

## Dates and timezones
Mindbody takes and returns dates and times as the site's local time with no UTC offset (`2026-10-18T08:00:00`). Pass dates and times the same way; the server does the zone arithmetic. One exception is known: a sale's `SaleDateTime` carries a UTC time of day, which `getSales`, `getSale` and `getClientPurchases` convert (D-11).
- The site's IANA timezone comes from `GET /site/sites` (cached 60 minutes). `MINDBODY_SITE_TIMEZONE` is used only when that record has no usable zone.
- Default date ranges are the site's calendar date, not the host's. Most read tools apply them only when neither date is given; see [Dates and Timezones](API.md#dates-and-timezones).
- `cancelAppointments` compares start times in the site zone and refuses to write if the zone cannot be resolved. Read tools fall back to UTC for default ranges, with one warning on stderr.
- DST: an ambiguous wall time (fall back) resolves to the earlier instant; a nonexistent one (spring forward) moves forward by the gap.

## Caching
The cache times are fixed; no setting changes them.
- Class data cached for 5 minutes
- Static data (locations, staff) cached for 60 minutes
- Cache clears automatically on write operations, for every site and principal
- Every entry is keyed by site and by the Mindbody principal whose credential fetched it (`src/cache/scope.ts`). `get`/`set`/`delete` are per principal; `getSiteWide`/`setSiteWide`/`deleteSiteWide` share an entry across principals of one site. Only site configuration is site-wide: the site record, locations, session types and class descriptions. Staff, classes and client data stay per principal until Mindbody is shown to give every staff member the same answer.
- The scope defaults to `MINDBODY_SITE_ID` and the source user (`sharedLoginScope`). STDIO uses that default, except with local + oauth, where each tool call runs as the one local user in that user's scope. Each HTTP request runs in the cache scope chosen for the verified caller (`src/httpServer.ts`), and each SSE message runs in the shared-login scope. With the shared credential every caller keeps the shared login principal. With `oauth` the principal is the `sub` claim of the caller's stored Mindbody token, keyed with that token's site (`src/cache/callerScope.ts`): two callers signed in with the same Mindbody login share entries, a refreshed access token keeps them, and a caller with no stored token runs with the cache bypassed (`runWithoutCache`), so nothing is read or written for them.
