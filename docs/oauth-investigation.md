# Mindbody OAuth 2.0 investigation (2026-11-18, updated 2026-12-02)

## Verdict

True OAuth works on this account, and a single MCP process can hold a separate OAuth token per end
user. That is the shape needed for "one MCP instance, many Mindbody identities".

But there is a hard constraint the earlier draft missed: **Public API v6 requires a staff user
token.** A consumer OAuth token authenticates successfully as the end user, yet every Public API v6
call is rejected (`Invalid user type` / `User token site id does not match requested site`). To use
OAuth with this MCP, each user must sign in as a **staff member of the target site** (`staff=true`
plus `subscriberId=<site id>`), not with their consumer account.

**Update 2026-12-02: the staff flow works end to end on `-99`.** A Native PKCE sign-in with
`staff=true&subscriberId=-99` returned a staff token that names the site, and Public API v6 accepted
it as the only user credential: `/client/clients` returned `TotalResults` 4,478, real client data
rather than the empty 200 a missing token gets. No `/usertoken/issue` call was needed. Still open:
attribution of writes to the signed-in person, and renewal (no refresh token on a Native client).
See "Staff flow (verified 2026-12-02)".

This investigation gathers the evidence that
the [beta deployment model](beta-smoke.md#beta-deployment-model) names as the condition for a hosted,
multi-user channel: Mindbody issuing per-user tokens, with the actor appearing in the records that
matter. It changes nothing in the server.

## What was actually built and verified

### OAuth client (created in the developer portal)

| Property | Value |
|---|---|
| Application type | Native (PKCE, public — no client secret) |
| Application nickname | `MindbodyMCP Sandbox OAuth Probe` |
| Client ID | Public identifier, shown on the portal's Credentials page; not repeated here |
| Redirect URI | `https://oauth.pstmn.io/v1/callback` |
| Status | Active |
| Allowed scopes | `email`, `openid`, `profile`, `Platform.Contacts.Api.Read/Write`, `Platform.Accounts.Api.Read`, `Mindbody.Api.Public.v6`, `Platform.ProductInventory.Api.Read/Write` |
| `offline_access` | **not** in allowed scopes |

The portal enforces HTTPS redirect URIs for **all** client types, including Native.
`http://localhost:8787/callback` is rejected client-side with *"URI must use HTTPS over HTTP
scheme"*. `https://localhost:8787/callback` passes the client-side check but fails server-side with
*"Unknown error occurred. Please try again later."* A public HTTPS callback was therefore used for
the local test; the authorization code appears in the browser URL and the harness exchanges it with
`--code`.

A portal form bug (`[ngRepeat:dupes]` on `tokenScopes`) makes the client list briefly look empty and
hides the Create button after submission. Reloading `/Account/Credentials` shows the client was in
fact created.

### Live probe results

The probe (then `scripts/oauth-probe.mjs`, since ported to
[`scripts/oauth-probe.ts`](../scripts/oauth-probe.ts)) drove the real identity provider and API.

| Probe | Result | Reading |
|---|---|---|
| OIDC discovery | 200 | authorization/token/userinfo/introspection/JWKS live; `S256` PKCE supported |
| `GET /public/v6/site/sites`, API key + `SiteId: -99` only | 200, 2 sites | sandbox reachable; API key and egress IP fine |
| `POST /public/v6/usertoken/issue`, site-99 owner credentials + `SiteId: -99` | 403 `DeniedAccess`, *"Staff identity authentication failed"* | owner account currently locked; not an OAuth client/config problem |
| Same call without `SiteId` | 400 `InvalidSiteId` | `SiteId` mandatory |
| Native PKCE authorize → callback → `/connect/token` | **200**, `access_token` len 2289, `expires_in: 3600` | code exchange works |
| `refresh_token` in response | **absent** | no `offline_access` scope on this client |
| `/connect/userinfo` with access token | 200 | identity claims present |
| `/connect/introspect` (public client, no secret) | 401 | expected for a Native client |
| API with consumer Bearer token **and** `SiteId: -99` | 401 *"User token site id does not match requested site"* | token has no matching site |
| API with consumer Bearer token, **no** `SiteId` | `/site/sites` 401 *"Invalid user type"*; `/client/clients`, `/staff/staff` 400 `InvalidSiteId` | **consumer tokens cannot call Public API v6 at all** |

Consumer access-token claims (no site claim):

```
iss, aud: ["Mindbody.Api.Public.v6", ".../resources"], scope: [openid, email, profile, Mindbody.Api.Public.v6]
sub / legacy_identifier: <consumer id>   UserType: "MindbodyUniversalConsumer"
idp: "Google"   given_name / family_name / email: <consumer profile>
```

The token identifies the person but carries **no `subscriberId` / `site_id`**, so the MCP cannot
route a consumer to the right site from the token alone.

### Staff flow (verified 2026-12-02)

Signed in as the sandbox source user (the site's demo owner) through the staff form, then exchanged
the code with `scripts/oauth-probe.ts --code`.

| Probe | Result | Reading |
|---|---|---|
| Native PKCE authorize (`staff=true`, `subscriberId=-99`) → `/connect/token` | **200**, `expires_in: 3600` | staff code exchange works with the same Native client |
| `refresh_token` | **absent** | still no `offline_access`; a Web client is needed for renewal |
| Access-token claims | `UserType: MindbodyAccountStaff`, `SubscriberId: -99`, `LegacySubscriberContext: -99`, `role: [IdentityServerUsers, MindbodyStaffLogin]`, user roles `[demo owner, MindbodySubscriberRole]`, `idp: local`, `amr: [pwd]` | **the token names its site**, so a server can route a user to a site from the token alone |
| `/connect/userinfo` | 200, the same site and role claims | |
| `/connect/introspect` (no secret) | 401 | expected for a Native client |
| `GET /site/sites`, Bearer + `Api-Key` + `SiteId: -99` | 200, `TotalResults` 2 | |
| `GET /client/clients?limit=5` | 200, **`TotalResults` 4,478**, 5 rows | the OAuth token unlocks client data (AGENTS.md defect class 4) |
| `GET /staff/staff?limit=5` | 200, `TotalResults` 141 | |

`UniqueSubscriberClaim` has the form `MindbodyStaffLogin:<site>:<id>:<login name>`, so it carries the
user's login name; the probe now hides it. One sample only: whether OAuth sign-in avoids the
intermittent `403 StaffMemberNotFound` that `/usertoken/issue` gives is not yet known.

### Staff flow (2026-11-18, blocked)

Adding `staff=true` and `subscriberId=-99` to the authorize request switches to a dedicated staff
sign-in; the page header confirms the target site as **"API Sandbox Site"**. No staff token was
obtained because the site-99 owner account is currently locked:

- `mindbodysandboxsite@gmail.com` → *"Reset your password and try logging in again after 30 minutes"*
  (site-99 owner account locked; this is the sandbox source user).
- The operator's personal consumer account → *"Please check your email and password"* (consumer
  account, not staff).
- `DemoOwner` → *"Please check your email and password"* (not a staff user on site `-99`).

The classic sandbox staff login at
<http://clients.mindbodyonline.com/classic/home?studioid=-99> displays the same
`mindbodysandboxsite@gmail.com` credentials publicly. Its "Staff sign-in" link redirects to the
same `signin.mindbodyonline.com` staff form and hits the same account lockout, so that route does not
unblock the OAuth flow.

Mindbody's own staff sign-in (revealed by that link) confirms the parameter shape used here:
`client_id=Mindbody.Web.Clients`, `response_type=code id_token`, `response_mode=form_post`,
`subscriberId=-99`, `staff=True`, and a scope list that **does** include `offline_access`. Our custom
Native client can use the same `subscriberId`/`staff` parameters, but its allowed scopes omit
`offline_access`.

The spec's `POST /usertoken/issue` request body is `{ Username, Password }`, documented as *"the
staff member's username … must exist as staff, owner, or admin on the site in the SiteId header"*.
So a staff token can also be minted per user with that endpoint, but it requires holding each user's
Mindbody staff password — strictly worse than the OAuth staff flow for a hosted service.

## Local test harness

[`scripts/oauth-probe.ts`](../scripts/oauth-probe.ts) drives the real flow. Its `--help` lists every
variable and exit code.

```bash
# The client ID is public, so it can be set in the shell.
export MB_OAUTH_CLIENT_ID=...                              # from the portal
export MB_OAUTH_REDIRECT_URI=https://oauth.pstmn.io/v1/callback
export MB_OAUTH_SUBSCRIBER_ID=-99 MB_OAUTH_STAFF=true      # staff sign-in on the sandbox

bun run oauth:probe --url
bun run oauth:probe --code <code>
```

### Attribution test

`--note-client <id>` (with `--code`) adds one client formula note with the OAuth token, reads back
who Mindbody credits (`StaffDisplayName`, `StaffFirstName`, `StaffLastName`), then deletes the note
and re-reads to confirm it is gone. `--control --note-client <id>` does the same with the server's
usual source-user token from `/usertoken/issue`, as the baseline. Formula notes were chosen because
the v6 record names its author, clients never see them, and the API can delete them.

Guards, all before the write: the client's first or last name must contain the word "test"; an
OAuth token's `SubscriberId` claim must equal the `SiteId` the note is written to; the `SiteId`
header must be sent. The note text starts `MCP OAuth attribution probe`, so one left behind by a
failed delete can be found and removed in the web app. Output prints the author fields only, never
the note's text or the client's name.

Production needs a second staff login, which the sandbox cannot provide. `bun run oauth:probe:prod`
is `scripts/mcp-launch.ts prod --confirm-prod --run scripts/oauth-probe.ts`; set
`MB_OAUTH_SUBSCRIBER_ID` to the production site ID. Each production run needs the operator's
approval.

**Production, 2026-12-04, control run.** A note with no appointment, written with the source-user
token on the test client, came back with `StaffDisplayName`, `StaffFirstName` and `StaffLastName`
all `null`, on the add response and on the read-back; it was deleted (HTTP 204). So a note without
an appointment records no author, as the sandbox suggested. `--note-appointment <id>` ties the note
to an appointment of the same client (checked before the write). Whether the author fields then
name the writer or the appointment's staff member is the next question: if the control and both
OAuth notes show the same name, the field is the appointment's staff and proves nothing.

**Production, 2026-12-04, notes on a past appointment of the test client.** Both a source-user
note and a note written with a test staff member's OAuth token (`MindbodyAccountStaff`,
`SubscriberId` the production site, roles `MindbodyStaffLogin` and `stylists`) came back credited
to the appointment's staff member, not to the writer. Both were deleted (HTTP 204). **A formula
note's author fields name the appointment's staff, so formula notes cannot prove attribution.** The
second test login was not used.

The same OAuth token read production with no `/usertoken/issue`: `/site/sites` 200 (2 sites),
`/client/clients` `TotalResults` 9,895, `/staff/staff` `TotalResults` 61. Staff OAuth sign-in
therefore works on production as on the sandbox.

**Next candidate: contact logs.** `ContactLog.CreatedBy` is documented as "the staff member who
created the contact log", and `addcontactlog` takes `Test: true`, which saves nothing.
`--contact-log` (with `--note-client`) sends only that dry run; `--commit` also adds a real log
(complete, unassigned, no follow-up date), reads it back and deletes it with `deletecontactlog`.
If the dry run already fills `CreatedBy`, attribution can be tested without saving a record, and
`--commit` then adds nothing.

**Production, 2026-12-04: attribution proven with contact logs.** On the test client, each log was
complete and unassigned, read back by ID and deleted (HTTP 200; a re-read no longer listed it):

| Token | Dry run (`Test: true`) | `CreatedBy` on read-back |
|---|---|---|
| Source user, `/usertoken/issue` (the owner login) | `Id` 0, no `CreatedBy` | staff 2, the owner |
| Test staff login, OAuth (`MindbodyAccountStaff`) | `Id` 0, no `CreatedBy` | staff 100000018, the test login |

The dry run never fills `CreatedBy`, so the test needs a real add. The add response gives the
creator's staff ID with empty names; the read-back gives the names. **Mindbody credits a write made
with a staff OAuth token to the signed-in staff member**, which is the condition the beta deployment model names for
revisiting the multi-user channel. One test login was enough to separate the two; the second was
not used.

`oauth:probe` is `scripts/mcp-launch.ts sandbox --run scripts/oauth-probe.ts`: the local launcher
reads the service account token from the OS store, resolves `~/.config/mindbody/sandbox.env` with
one `op inject`, and starts the probe with the resolved values and without the token
([`docs/SECRETS.md`](SECRETS.md)). `--run` takes only scripts on the launcher's `DEV_SCRIPTS`
list, and on prod also needs `--confirm-prod`. The launcher resolves only `MINDBODY_*` pointers, so a Web client's secret
needs that filter widened before the probe can read it. Unlike `op run`, the launcher does not mask
secret values in output, so the probe's own redaction is the only guard.

- `--url` saves the PKCE verifier and state to a mode-0600 temp file; `--code` reuses it and deletes
  it after the exchange. The sign-in code is single use (RFC 6749 §4.1.2); the access token is not:
  it lasts `expires_in` (3600 s) and serves any number of calls.
- `--code <code> --keep-token` keeps the access token in the OS secret store, in the same stores
  as the 1Password SAT (Windows DPAPI file, macOS Keychain, Linux libsecret), one slot per site
  (`scripts/oauth-token-store.ts`). `--stored` reuses it without a new sign-in until a minute before
  it expires; an expired or mismatched entry is deleted when found. `--forget-token` deletes it.
  The token goes in on stdin and comes back on a child's stdout, never in argv or a log.
- Config comes from the environment only, built by the launcher. The probe reads no `.env` file. `MINDBODY_SITE_ID` defaults to `-99`, because the sandbox ref file pins no site.
- Output never includes a full token, code or secret (12-character pawprints), any personal claim
  (token and userinfo claims show values only for routing claims such as issuer, scope, user type
  and anything naming a site, subscriber or staff), or any record content (API answers show status,
  error code, `TotalResults` and row counts).
- `MB_OAUTH_OMIT_SITE_ID=true` drops the `SiteId` header, used to isolate the consumer-token failure.
- `/client/clients` answers an empty 200 when a token does not unlock client data, so its
  `TotalResults` (4,478 on the sandbox with the OAuth staff token, 2026-12-02) is the signal, not its status.
- Gate 13 rule 4 exempts the probe, like `scripts/mb-auth-check.ts`: the server's client cannot
  carry an OAuth bearer token, and the probe pages no list
  ([`docs/quality-gates.md`](quality-gates.md)).

## Remaining blockers / next steps

1. ~~Prove the staff OAuth flow end to end on `-99`.~~ Done 2026-12-02 (see above). Still to watch:
   whether OAuth sign-in keeps working while `/usertoken/issue` answers `403 StaffMemberNotFound`.
2. ~~**Prove attribution.**~~ Done on production 2026-12-04 with contact logs (see "Attribution
   test"). Formula notes cannot show it: they name the appointment's staff member.
3. **Create a Web OAuth client with a real HTTPS callback** for hosted use. Native clients cannot get
   `offline_access` on this account, so tokens expire after 1 hour with no renewal. A hosted
   callback is an infrastructure change, which the beta deployment model rules out until an operator approves a hosted channel.
4. Decide the token-store design (encrypted, per-user, refresh under a per-user lock). Refresh tokens
   belong in a secret store, never in this repo.
5. Add the user identity to cache keys — otherwise one user can read another user's cached client
   records. This is the highest-risk part of the change.

## Architecture impact on this MCP server

- **Request identity.** HTTP/SSE already authenticates callers (Cloudflare Access JWT / bearer
  token). That verified identity becomes the key into a per-user token store. STDIO mode has no
  per-user boundary and should keep the single-credential model.
- **Token store.** Replace the singleton in `src/api/auth.ts` with a per-user store holding access
  token, refresh token, expiry, scope and site id. Fail closed when a user has no consent.
- **Client injection.** Tools already accept an injected `client`; construct it per request with the
  user's auth headers. The global `mindbodyClient` stays as the single-tenant fallback only.
- **Cache.** Keys must include user identity (or at least site + permission scope).
- **Writes.** Bookings/cancellations will be attributed to the consenting staff user; existing
  permission assumptions must be re-tested.
- **Consent UX.** Callback endpoint, state/nonce validation and a secure refresh-token store are new
  operational requirements.

## Caveats

- Mindbody's `docs/openapi.json` is Swagger 2.0 and does **not** describe the OAuth endpoints; it
  only marks `authorization` as an optional header. Do not infer OAuth details from it.
- The OIDC discovery document advertises `offline_access`, but this Native client's allowed scopes do
  not include it — the discovery document is capability, not entitlement.
- The `PG.ConsumerActivity.Api.*` scopes target a separate Consumer Activity API at
  `/partnergateway/consumeractivity`; they are not a workaround for Public API v6.
- Client ID is a public identifier; client secret (when a Web client is created) and all tokens must
  stay in 1Password/secret storage and never in the repo.
