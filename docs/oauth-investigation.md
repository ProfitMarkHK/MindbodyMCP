# Mindbody OAuth 2.0 investigation (2026-11-18, updated 2026-12-17)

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

**Update 2026-12-08.** Two findings and a waiting list. The identity provider lists a revocation
endpoint and accepts a client secret by form or HTTP Basic. On the sandbox, the API key alone reads
a known client's purchases, visits, schedule, contracts and balances with the same answer a token
gets, so a hosted server cannot leave per-user access control to Mindbody. A Web client then
answered the rest the same day: it receives a refresh token, the refresh rotates and keeps the
staff and site claims, the email is in userinfo only and is not marked verified, and no access-token
claim carries the v6 staff ID. **Update 2026-12-10:** the kept refresh token was accepted 27.2 hours
after its last rotation (Q5: yes), rotating again and unlocking client data; a fresh Web sign-in
then showed that a second use of an old refresh token is accepted (Q3), and that `sub` is
unchanged across a refresh (Q4). A production sign-in on 2026-12-11 gave the same answers, and its
kept refresh token was still accepted 48.5 hours later (Q5, 2026-12-13). See "Web client, refresh
and key-only reads (2026-12-08)".

**Update 2026-12-17 (#194).** The sandbox Web client accepts only the hybrid flow: `response_type=code`
is refused with `unauthorized_client` in every response mode, before and after a staff web sign-in,
while `code id_token` reaches the staff form and completes. This is the client's configuration, not
sandbox state. Hosted sign-in now uses `code id_token` with `form_post` and validates the `id_token`.
See "Web client response types (2026-12-17)".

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
scheme"*. On 2026-11-18, `https://localhost:8787/callback` passed the client-side check but failed
server-side with *"Unknown error occurred. Please try again later."* That no longer holds for a new
Web client: on 2026-12-17 the portal accepted `https://127.0.0.1` and `https://localhost` redirects
(see "Loopback redirect URIs on a Web client (2026-12-17)"). A public HTTPS callback was used for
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
| `GET /client/clients?limit=5` | 200, **`TotalResults` 4,478**, 5 rows | the OAuth token unlocks client data (defect class 4 in [`mindbody-spec-discrepancies.md`](mindbody-spec-discrepancies.md)) |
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

> **Updated 2026-12-11.** The classic page no longer displays credentials; it says "For login
> credentials, sign in to the Developer Portal → Account → API Credentials". Its
> **Staff sign-in** link does reach the staff form, with `subscriberId=-99` and `staff=true`, and
> signing the source user in there cleared a `403 StaffMemberNotFound` from
> `/usertoken/issue` the same day — so the lockout recorded above was not permanent, and no
> password reset was needed. The account in use was
> `mindbodysandboxnegative99@gmail.com`, not the `mindbodysandboxsite@gmail.com` named above.
> The consumer "Sign In" on that page authorizes with `staff=False` and cannot sign a source
> account in. Durable runbook:
> [`SETUP.md`](SETUP.md) → Troubleshooting → Authentication Errors, and
> [`LOCAL_DEV.md`](LOCAL_DEV.md) → "Recovering a refused user token".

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

`--note-client <id> --contact-log` (with `--code` or `--stored`) sends one contact log for that client
with the OAuth token as a dry run (`Test: true`), which saves nothing. `--commit` also adds a real log,
reads back who Mindbody credits (`CreatedBy`), then deletes the log and re-reads to confirm it is gone.
`--control` in place of `--code` does the same with the server's usual source-user token from
`/usertoken/issue`, as the baseline.

Guards, all before the write: on a production site the client's first or last name must contain
the word "test" (the sandbox holds only fixtures, so any client there will do); an
OAuth token's `SubscriberId` claim must equal the `SiteId` the log is written to; the `SiteId`
header must be sent. The delete is sent once even when the read-back request fails, and a delete that
cannot be confirmed is reported as `DELETE NOT CONFIRMED`. The log's text starts `MCP OAuth attribution probe`, so one left behind by a
failed delete can be found and removed in the web app. Output prints the creator fields only, never
the log's text or the client's name.

The test first used client formula notes, because the v6 record names its author, clients never see
them, and the API can delete them. The two formula note results below ruled them out, and the probe no
longer has that mode (`--note-client` alone, `--note-appointment`).

Production needs a second staff login, which the sandbox cannot provide. `bun run oauth:probe:prod`
is `scripts/mcp-launch.ts prod --confirm-prod --run scripts/oauth-probe.ts`; set
`MB_OAUTH_SUBSCRIBER_ID` to the production site ID. The OAuth client's `MB_OAUTH_CLIENT_ID` and
`MB_OAUTH_CLIENT_SECRET` pointers go in `~/.config/mindbody/prod.env`, the ref file the prod
profile reads. Each production run needs the operator's approval.

**Production, 2026-12-04, control run.** A note with no appointment, written with the source-user
token on the test client, came back with `StaffDisplayName`, `StaffFirstName` and `StaffLastName`
all `null`, on the add response and on the read-back; it was deleted (HTTP 204). So a note without
an appointment records no author, as the sandbox suggested. `--note-appointment <id>` tied the note
to an appointment of the same client (checked before the write). Whether the author fields then
name the writer or the appointment's staff member was the next question: if the control and both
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

**The replacement: contact logs.** `ContactLog.CreatedBy` is documented as "the staff member who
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

On 2026-12-26, the MCP server on sandbox `-99` used the shared source login for #188.
`/usertoken/issue` returned `User.Id` 100000348. A dry run returned no log ID.
The first deletion took effect but the client rejected the empty response. A fresh read confirmed
the log was gone. After accepting the documented empty HTTP 200 for this endpoint, a new
`addContactLog` followed by `getClientContactLogs` returned the unique test text and
`CreatedBy.Id` 100000348. `deleteContactLog` reported success and a final read confirmed
the log was gone. This verifies shared credentials through MCP. Staff OAuth was unavailable.

The dry run never fills `CreatedBy`, so the test needs a real add. The add response gives the
creator's staff ID with empty names; the read-back gives the names. **Mindbody credits a write made
with a staff OAuth token to the signed-in staff member**, which is the condition the beta deployment model names for
revisiting the multi-user channel. One test login was enough to separate the two; the second was
not used.

`oauth:probe` is `scripts/mcp-launch.ts sandbox --run scripts/oauth-probe.ts`: the local launcher
reads the service account token from the OS store, resolves `~/.config/mindbody/sandbox.env` with
one `op inject`, and starts the probe with the resolved values and without the token
([`docs/SECRETS.md`](SECRETS.md)). `--run` takes only scripts on the launcher's `DEV_SCRIPTS`
list, and on prod also needs `--confirm-prod`. The launcher resolves `MINDBODY_*` pointers and, for a
`--run` dev script only, `MB_OAUTH_CLIENT_ID` and `MB_OAUTH_CLIENT_SECRET` pointers, which must be `op://` references
([`docs/SECRETS.md`](SECRETS.md)). Unlike `op run`, the launcher does not mask
secret values in output, so the probe's own redaction is the only guard.

- With no mode flag the probe listens for the callback on plain HTTP. A Web client cannot use that with
  its defaults: the portal refuses an HTTP redirect URI, and a browser never sends a `fragment`
  response to a server, so the probe refuses that mode. Use `--url`, then `--code`.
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
  carry an OAuth bearer token, and the probe reads at most one small page of a list (`--key-only`)
  ([`docs/quality-gates.md`](quality-gates.md)).

## Web client, refresh and key-only reads (2026-12-08)

Issue #162 needs a refresh token and a known identity before a hosted server can hold one Mindbody
sign-in per user. This spike lists the questions that decide it. Two need nothing from the
operator and were measured on 2026-12-08 (Q8, Q9). The other seven need a Web OAuth client and a
browser sign-in, which only the operator can do. The operator created the client and signed in on
2026-12-08, which answered five of them; Q5 needs 24 hours and Q3 is held until after it. The
probe answers each with one command (see "Operator steps").

| # | Question | Status |
|---|---|---|
| Q1 | Does a Web client's token response contain a `refresh_token` when `offline_access` is requested? | **yes** (sandbox 2026-12-08; production 2026-12-11) |
| Q2 | Does a `refresh_token` grant return a new access token, and a new refresh token (rotation)? | **yes to both: it rotates** (sandbox 2026-12-08; production 2026-12-11) |
| Q3 | After a refresh, is the old refresh token accepted or refused on a second use? | **accepted** (sandbox 2026-12-10; production 2026-12-11): the second use answered HTTP 200 and rotated again, so the reuse did not revoke the newer token |
| Q4 | Do the refreshed token's `UserType`, `SubscriberId` and `sub` equal the original's? | **yes to all three** (sandbox 2026-12-08/10; production 2026-12-11) |
| Q5 | Is the refresh token still accepted 24 hours later? What lifetime does the response state? | **yes on both sites**: sandbox accepted 27.2 hours after its last rotation (2026-12-10); production accepted 48.5 hours after it was kept (2026-12-13); no lifetime is stated beyond `expires_in=3600` for the access token |
| Q6 | Do the access token, id_token or `/connect/userinfo` carry `email` and `email_verified`? Is the email the login name inside `UniqueSubscriberClaim`? | **`email` in userinfo only; no `email_verified` anywhere; the email equals the login name** (sandbox 2026-12-08; production 2026-12-11) |
| Q7 | Is the ID inside `UniqueSubscriberClaim` the staff ID in `CreatedBy` of a contact log written with the same token? | **no, and no other access-token claim holds it** (2026-12-08) |
| Q8 | Does discovery list a revocation endpoint, and which token-endpoint auth methods and grants? | measured, below |
| Q9 | Which GET endpoints the server calls answer with data to the API key alone? | measured on the sandbox, below |

**Q5 was answered on 2026-12-10.** An earlier attempt that day did not: the kept token was 17.5
hours old then, because a refresh at 2026-12-09T09:30Z had rotated it, and the request was refused
with `invalid_client`. That error is a client-authentication failure, not a refusal of the refresh
token: the shell had no `MB_OAUTH_CLIENT_TYPE`, so the probe defaulted to a native client and sent
no secret for a Web client. The launcher now infers the Web type from the configured secret, and a
later run, 27.2 hours after the rotation, answered `HTTP 200 accepted`: the refresh token outlives
a day, it rotated again, `UserType` and `SubscriberId` were unchanged, and the new access token read
`/client/clients` with `TotalResults` 4513. No lifetime is stated for the refresh token. A
successful refresh restarts the clock, so the kept entry is fresh again. Each run printed no token
value.

**Q3 and `sub` were answered the same day**, by a fresh Web sign-in (`--code <code> --keep-token`,
no `--no-reuse`). The first refresh rotated the token; sending the original one again answered
`HTTP 200 accepted`, and it rotated once more, so reuse neither fails nor revokes the newer token.
The Q4 line reported `UserType`, `SubscriberId` and `sub` all unchanged (`sub same: yes`), printing
no claim value.

**Renewal is workable for #162.** A Web-client refresh token lasted more than a day and survived a
second use of an older one. A token store must still write the rotated refresh token before it uses
the new access token, and refresh each caller under a lock to avoid churn, but neither a lost write
nor a raced reuse ends the session: the next refresh can use whichever token the store kept.

**Production, 2026-12-11: the same answers.** With the operator's approval, a Web sign-in on the
production site (staff login, `staff=true`, `subscriberId` the production site ID) repeated the
flow: the token response held a refresh token; the refresh rotated and kept `UserType`,
`SubscriberId` and `sub`; the old refresh token was accepted on a second use; `email` appeared
only in userinfo, unverified and equal to the login name; and the token read `/client/clients`,
`/site/sites` and `/staff/staff` without `/usertoken/issue`. The production refresh token was kept
in the OS store for its site; 48.5 hours later it was still accepted (Q5, 2026-12-13), rotated
again, and the new access token read the same endpoints.

### Q1 to Q7: Web client sign-in (sandbox, measured 2026-12-08)

The operator created a Web client in the developer portal. **The portal offers a Web client the
same fixed, non-editable scope list as a Native one, with no `offline_access`:** `email`, `openid`,
`profile`, `Platform.Contacts.Api.Read/Write`, `Platform.Accounts.Api.Read`,
`Mindbody.Api.Public.v6`, `Platform.ProductInventory.Api.Read/Write`. The authorize request asked
for `offline_access` anyway and was not refused: the staff sign-in form for site `-99` appeared,
and the token came back with the scope. So the portal's list is not the whole entitlement of a Web
client. Whether a Native client would also be granted the scope if it asked was not re-tested.

Signed in as the sandbox source user (the demo owner), `code id_token` in the fragment, secret sent
by `client_secret_post`, then `bun run oauth:probe --code <code> --keep-token --no-reuse`:

| Probe | Result | Reading |
|---|---|---|
| Code exchange | 200, `expires_in: 3600`, `refresh_token` present (length 66) | Q1: a Web client gets a refresh token |
| Access-token `scope` | `openid email profile Mindbody.Api.Public.v6 offline_access` | the scope was granted, not just requested |
| Access-token claims | `UserType: MindbodyAccountStaff`, `SubscriberId: -99`, the same roles as the Native run | |
| Lifetime stated | only `expires_in=3600`; nothing for the refresh token | Q5 has to be measured |
| `/connect/introspect` with the secret | 200, the same claims and `scope` | a Web client can introspect; the Native one got 401 |
| `refresh_token` grant | 200, new access token, new refresh token | Q2: the refresh token rotates |
| Refreshed token's `UserType`, `SubscriberId` | unchanged | Q4 |
| `GET /client/clients?limit=5` with the refreshed token | 200, `TotalResults` 4,494 | the refreshed token unlocks client data |
| Old refresh token sent again | not sent (`--no-reuse`) | Q3 held: a reuse may revoke the chain, and the kept token is needed for Q5 |
| `email` claim | absent from the access token and the id_token; present in `/connect/userinfo` | Q6: reading the email costs one userinfo call |
| `email_verified` claim | absent everywhere | the email cannot be treated as verified |
| Email against the login name in `UniqueSubscriberClaim` | equal | on this login the email is the login name |

Q7, with the kept token and `--stored --note-client <id> --contact-log --commit`: the dry run gave
`Id` 0 and no `CreatedBy`; the real log read back with `CreatedBy.Id` 100000333 ("Site Owner"),
and was deleted (HTTP 200; a re-read no longer listed it). The ID inside `UniqueSubscriberClaim`
is not that staff ID. Each ID-like claim of the same access token (`sub`, `nameid`,
`legacy_identifier`, `unique_name`, `CustomerAccountId`, `UserGroup`, `UniqueSubscriberClaim`) was
then compared with it: none equals or contains it. The userinfo answer was not compared.

Readings for #162:

- Renewal is possible with a Web client: the refresh token was accepted 27.2 hours after its last
  rotation (Q5, 2026-12-10), with no lifetime stated for it. Because the refresh token rotates, a
  store must save the new one before it uses the new access token. An old refresh token still works
  after a rotation (Q3), so a lost write or a race costs a stale entry, not the session.
- **The token does not name the v6 staff member.** A cache or a token record keyed on "the staff
  ID from the token" has nothing to read; `sub` identifies the login and is the available key. It
  stayed the same across a refresh (Q4, 2026-12-10), so it is stable enough to key on. Learning the
  staff ID needs a lookup, for example the login's email against the staff list, which is untested.
- Binding a caller to a login by email is possible only through userinfo, and the email is
  unverified. The sandbox's one known staff login is shared, so its email matches no real caller.
- One sample, one login (the demo owner), sandbox only.

### Q8: OIDC discovery (measured 2026-12-08)

`bun run scripts/oauth-probe.ts --discovery` reads the public document
`https://signin.mindbodyonline.com/.well-known/openid-configuration`. No credentials are sent.

| Field | Value |
|---|---|
| `revocation_endpoint` | `https://signin.mindbodyonline.com/connect/revocation` (listed) |
| `token_endpoint_auth_methods_supported` | `client_secret_basic`, `client_secret_post` |
| `revocation_endpoint_auth_methods_supported` | `client_secret_basic`, `client_secret_post` |
| `grant_types_supported` | `authorization_code`, `client_credentials`, `refresh_token`, `implicit`, `password`, `urn:openid:params:grant-type:ciba`, `delegation`, `otp_token`, `urn:ietf:params:oauth:grant-type:token-exchange` |
| `response_types_supported` | `code`, `token`, `id_token`, `id_token token`, `code id_token`, `code token`, `code id_token token` |
| `response_modes_supported` | `form_post`, `query`, `fragment` |
| `code_challenge_methods_supported` | `plain`, `S256` |
| `claims_supported` | `openid`, `email`, `profile` |
| `scopes_supported` | 359 scopes, including `offline_access` and `Mindbody.Api.Public.v6` |
| `dpop_signing_alg_values_supported` | listed |

Readings:

- A Web client can send its secret in the form body or as HTTP Basic. The probe sends it in the
  body by default; `MB_OAUTH_CLIENT_AUTH=basic` switches. No `private_key_jwt`, so the secret is a
  shared secret the hosted server must hold.
- Tokens can be revoked at sign-out (`/connect/revocation`), with the same client authentication.
- `claims_supported` names scopes, not claims, and does not list `email_verified`. Whether a staff
  token carries it is Q6, which only a sign-in can answer.
- As noted under Caveats, discovery lists what the identity provider can do, not what a client is
  allowed. `offline_access` is listed here, but the Native client was refused it.

### Q9: API key alone against a user token (sandbox, measured 2026-12-08)

`bun run oauth:probe --key-only` takes every GET path the server calls (the paths in
`src/api/specPaths.ts` that appear as string literals under `src/`, 32 today) and sends each one
twice to the sandbox (`SiteId: -99`): once with `Api-Key` and `SiteId` only, once with a user
token as well. Paged paths send `Limit=5&Offset=0`. Required IDs come from earlier answers in the
same run: a location from `/site/locations`, a class from `/class/classes`, and a client and an
appointment session type from `/appointment/staffappointments`. The probe prints only the status,
the Mindbody error code, `TotalResults`, list lengths, the number of filled top-level keys, and
whether the two bodies are byte-identical. No record content, IDs or names are printed.

**Token state: known.** The comparison token was the source user's, from `POST /usertoken/issue`,
which answered HTTP 200 on every run that day. That is the owner login, so the token column is the
most a token can see on this site. A staff OAuth token with a narrower role was not measured.

| Path | Key only | User token | Counts match | Same body |
|---|---|---|---|---|
| `/site/sites` | 200, TotalResults 1, `Sites[1]` | 200, TotalResults 1, `Sites[1]` | yes | yes |
| `/site/locations` | 200, TotalResults 3, `Locations[3]` | 200, TotalResults 3, `Locations[3]` | yes | yes |
| `/site/programs` | 200, TotalResults 8, `Programs[5]` | 200, TotalResults 8, `Programs[5]` | yes | yes |
| `/site/sessiontypes` | 200, TotalResults 95, `SessionTypes[5]` | 200, TotalResults 95, `SessionTypes[5]` | yes | yes |
| `/site/resources` | 200, TotalResults 8, `Resources[5]` | 200, TotalResults 8, `Resources[5]` | yes | yes |
| `/site/activationcode` | 200, 2 filled keys | 200, 2 filled keys | yes | yes |
| `/staff/staff` | 200, TotalResults 141, `StaffMembers[5]` | 200, TotalResults 141, `StaffMembers[5]` | yes | **no** |
| `/class/classdescriptions` | 200, TotalResults 271, `ClassDescriptions[5]` | 200, TotalResults 271, `ClassDescriptions[5]` | yes | yes |
| `/class/classes` | 200, TotalResults 82, `Classes[5]` | 200, TotalResults 82, `Classes[5]` | yes | yes |
| `/class/classschedules` | 200, TotalResults 22, `ClassSchedules[5]` | 200, TotalResults 22, `ClassSchedules[5]` | yes | yes |
| `/class/classvisits` | 200, `Class.Visits[2]` | 200, `Class.Visits[2]` | yes | yes |
| `/class/waitlistentries` | **400 `InvalidPermissionConfiguration`** | 200, TotalResults 0 | no | no |
| `/enrollment/enrollments` | 200, TotalResults 3, `Enrollments[3]` | 200, TotalResults 3, `Enrollments[3]` | yes | **no** |
| `/appointment/staffappointments` | **200, TotalResults 0** | 200, TotalResults 568, `Appointments[5]` | no | no |
| `/appointment/scheduleitems` | **403 `DeniedAccess`** | 200, TotalResults 1, `StaffMembers[1]` | no | no |
| `/appointment/activesessiontimes` | 200, TotalResults 216, `ActiveSessionTimes[5]` | 200, TotalResults 216, `ActiveSessionTimes[5]` | yes | yes |
| `/appointment/bookableitems` | 200, **TotalResults 56** | 200, TotalResults 68 | no | no |
| `/sale/sales` | 200, TotalResults 2756, `Sales[5]` | 200, TotalResults 2756, `Sales[5]` | yes | yes |
| `/sale/services` | 200, **TotalResults 7** | 200, TotalResults 21 | no | no |
| `/sale/packages` | 200, TotalResults 1, `Packages[1]` | 200, TotalResults 1, `Packages[1]` | yes | yes |
| `/sale/products` | 200, **TotalResults 12** | 200, TotalResults 41 | no | no |
| `/sale/contracts` | **400 `InvalidParameter`** | 200, TotalResults 0 | no | no |
| `/sale/custompaymentmethods` | 200, TotalResults 0, `PaymentMethods[2]` | 200, TotalResults 0, `PaymentMethods[2]` | yes | yes |
| `/client/clients` | **200, TotalResults 0** | 200, TotalResults 4490, `Clients[5]` | no | no |
| `/client/clientcompleteinfo` | 200, client, `ClientServices[9]`, `ClientContracts[3]`, `ClientArrivals[1]` | the same | yes | yes |
| `/client/activeclientmemberships` | 200, TotalResults 0 | 200, TotalResults 0 | yes | yes |
| `/client/clientaccountbalances` | 200, TotalResults 1, `Clients[1]` | 200, TotalResults 1, `Clients[1]` | yes | yes |
| `/client/clientcontracts` | 200, TotalResults 3, `Contracts[3]` | 200, TotalResults 3, `Contracts[3]` | yes | yes |
| `/client/clientformulanotes` | **403 `DeniedAccess`** | 200, TotalResults 0 | no | no |
| `/client/clientpurchases` | 200, TotalResults 12, `Purchases[5]` | 200, TotalResults 12, `Purchases[5]` | yes | yes |
| `/client/clientschedule` | 200, TotalResults 1, `Visits[1]` | 200, TotalResults 1, `Visits[1]` | yes | yes |
| `/client/clientvisits` | 200, TotalResults 4, `Visits[4]` | 200, TotalResults 4, `Visits[4]` | yes | yes |

Readings:

- **The API key alone reads a known client's records.** `clientcompleteinfo`, `clientpurchases`,
  `clientvisits`, `clientschedule`, `clientcontracts` and `clientaccountbalances` returned
  byte-identical bodies with and without the token. Of the reads about clients, only the client
  search (`/client/clients`) and formula notes are held back. So on this site the user token does
  not protect client data from anyone who holds the API key and a client ID, and a hosted
  per-user design cannot rely on Mindbody to refuse those reads: the server must check the caller
  itself. Whether a narrower staff role sees less with its token is a separate question.
- **The two empty 200s are the trap defect class 4 (`mindbody-spec-discrepancies.md`) describes.** `/client/clients` and
  `/appointment/staffappointments` answer 200 with `TotalResults` 0 to the key alone, while the
  token gets 4,490 and 568 rows.
- **Four paths refuse the key alone outright:** waitlist entries (400
  `InvalidPermissionConfiguration`), schedule items and formula notes (403 `DeniedAccess`), and
  contracts (400 `InvalidParameter`, an error code that does not name the missing token).
- **Three paths return a subset:** services (7 of 21), products (12 of 41) and bookable items
  (56 of 68). The likeliest reading is that the key alone sees only what is sold or bookable
  online; this was not checked field by field.
- **Two paths return the same rows with different content:** `/staff/staff` (the spec says a
  request without a sufficient token gets a reduced set of staff fields) and
  `/enrollment/enrollments`.
- Everything else, site configuration, classes, sales and class visits, is the same with or
  without the token.

One sandbox site, one sample of each ID (a client with appointments, the first class this week,
the first location), owner token. Production was not measured.

### Operator steps

Everything below runs on the sandbox only. Steps 1 and 3 need the operator; the rest are commands.
The probe prints a `Qn` line for each answer.

1. **Create the Web client.** In the Mindbody developer portal, open Credentials
   (`/Account/Credentials`) and create an OAuth client:
   - Application type: **Web**.
   - Nickname: `MindbodyMCP Sandbox OAuth Web Probe`.
   - Redirect URI: `https://oauth.pstmn.io/v1/callback`. The portal accepts only HTTPS, and the
     probe reads the code from the browser's address bar, so no hosted callback is needed.
   - Allowed scopes: the portal's list is fixed and has no `offline_access` (2026-12-08). Leave it
     as it is and request `offline_access` in the authorize call (step 2): the sandbox granted it.
   - Copy the client ID (public) and the client secret.
2. **Store the secret.** Put the secret in a field of the sandbox 1Password item the service
   account can read. Add one line to `~/.config/mindbody/sandbox.env`, a pointer and never the
   value: `MB_OAUTH_CLIENT_SECRET=op://<vault>/<sandbox-item>/<field>`. The launcher resolves it
   for the probe only. The client ID can go in the same file as
   `MB_OAUTH_CLIENT_ID=op://<vault>/<sandbox-item>/<field>`, in which case it wins over the shell
   value and the `export MB_OAUTH_CLIENT_ID` line below is not needed. Then set the non-secret
   settings in the shell:

   ```bash
   export MB_OAUTH_CLIENT_ID=<web client ID>
   export MB_OAUTH_REDIRECT_URI=https://oauth.pstmn.io/v1/callback
   export MB_OAUTH_SUBSCRIBER_ID=-99 MB_OAUTH_STAFF=true
   export MB_OAUTH_SCOPE="openid email profile Mindbody.Api.Public.v6 offline_access"
   bun run oauth:probe --forget-token
   ```

   The launcher sets `MB_OAUTH_CLIENT_TYPE=web` for the probe when a client secret is
   configured, because only a Web client has one; export it only to override that (a Native
   client needs `MB_OAUTH_CLIENT_TYPE=native`).

3. **Sign in.** Run `bun run oauth:probe --url`, open the printed URL and sign in through the staff
   form with a sandbox staff login. A Web client asks for `code id_token` by default, so the
   browser lands on `https://oauth.pstmn.io/v1/callback#code=…&id_token=…&state=…`. Copy only the
   `code` value. Do not fall back to `MB_OAUTH_RESPONSE_TYPE=code` for a Web client: it is refused
   with `unauthorized_client` (2026-12-17). That setting is for a Native client.
4. **Q1, Q2, Q3, Q4 and Q6.** At once, since a code is short-lived and single use:

   ```bash
   bun run oauth:probe --code <code> --keep-token
   ```

   Read the `Q1` line (refresh token present, lifetimes stated), `Q2` (new access token, rotated
   or not), `Q3` (second use of the old refresh token; if refused and the token rotated, whether
   the newer one survived), `Q4` (`UserType` and `SubscriberId` before and after, and `sub` as
   same/different only) and the three
   `Q6` lines (access token, id_token, userinfo; yes/no only). The run keeps the newest access and
   refresh tokens in the OS secret store. If the token exchange answers `invalid_client`, set
   `MB_OAUTH_CLIENT_AUTH=basic` and start again at step 3.
   If the `Q3` line ends "the reuse revoked the newer token too", nothing usable was kept for Q5:
   sign in again (step 3) and run `bun run oauth:probe --code <code> --keep-token --no-reuse`.
   If a `Q3` line says "no verdict", the server answered with something other than `invalid_grant`,
   such as a 429 or 5xx. The newer refresh token is still kept, and Q3 stays unanswered.
5. **Q7.** Within the hour the kept access token lasts, with any sandbox client:

   ```bash
   bun run oauth:probe --stored --note-client <sandbox client ID> --contact-log --commit
   ```

   This is a real write on the sandbox: it adds one contact log, reads it back and deletes it. The
   `Q7` line says whether the staff ID in `UniqueSubscriberClaim` equals `CreatedBy.Id`. If the
   access token has expired, run `bun run oauth:probe --refresh-stored` first. That rotates the
   kept refresh token, so the 24-hour clock in step 6 restarts from that run.
6. **Q5, 24 hours later.** At least 24 hours after the last run that kept a refresh token, with no
   refresh in between (answered 2026-12-10: accepted at 27.2 hours; a rerun repeats the check and
   rotates the token again):

   ```bash
   bun run oauth:probe --refresh-stored
   ```

   The `Q5` line gives the refresh token's age in hours and whether it was accepted, with the
   error code if not, and any lifetime the response states. It also repeats the `Q4` comparison
   against the sign-in; the kept entry stores no `sub`, so that comparison reads
   `sub same: unmeasured` there. The `--code` run in step 4 is the one that compares it.
7. **Clean up.** `bun run oauth:probe --forget-token` deletes both kept tokens.

Record each answer in the table at the top of this section, with the date.

## Web client response types (2026-12-17)

Issue #194: on 2026-12-16 the sandbox Web client (redirect `https://oauth.pstmn.io/v1/callback`,
scope `openid email profile Mindbody.Api.Public.v6 offline_access`, `staff=true`,
`subscriberId=-99`) refused `response_type=code` at `/connect/authorize` but accepted
`code id_token`. Three causes were open: (1) the client's configuration, (2) sandbox state that a
Mindbody web sign-in clears, as it did for `/usertoken/issue` on 2026-12-11, or (3) a disabled
client or changed redirect URI.

Method: each authorize request was opened in a browser and stopped at the first page. Refusals land
on `https://signin.mindbodyonline.com/Error?error=<base64 JSON>`; the JSON's `detail` is the OAuth
error. State, nonce and PKCE challenge were fixed dummy values for the refusal tests, so no
request could complete. The client ID is the public ID of the sandbox Web client
(`MB_OAUTH_CLIENT_ID` in `~/.config/mindbody/sandbox.env`).

**Variants, 2026-12-17 (T3 preview browser, incognito profile, about 07:30Z):**

| `response_type` | `response_mode` | Other change | Result |
|---|---|---|---|
| `code` | `query` | none | refused, 400 `invalid-parameter`, `unauthorized_client` |
| `code` | `query` | no `staff`, no `subscriberId` | refused, `unauthorized_client` |
| `code` | `query` | unknown client ID (all zeros) | refused, `unauthorized_client` |
| `id_token` | `fragment` | none | refused, `unauthorized_client` |
| `code token` | `fragment` | none | refused, `invalid_request` |
| `code id_token` | `form_post` | none | **accepted**: staff sign-in form for `-99` |
| `code id_token` | `form_post` | no `nonce` | refused, `invalid_request` |

**Before and after a staff web sign-in, 2026-12-17 (Microsoft Edge, fresh context each):**

| Time (UTC) | Step | `code` + `query` | `code` + `form_post` | `code id_token` + `form_post` |
|---|---|---|---|---|
| 07:47:38 | before | refused, `unauthorized_client` | refused, `unauthorized_client` | accepted, staff form |
| 07:48:17 | `scripts/mb-web-login.ts` (Edge, `CHROME_CHANNEL=msedge`) signed the sandbox source user in; landed on `/ASP/login_sel_loc.asp` | | | |
| 07:48:22 | after | refused, `unauthorized_client` | refused, `unauthorized_client` | accepted, staff form |

**Full hybrid sign-in, 2026-12-17 07:49Z (Edge):** `bun run oauth:probe --url` (Web default,
`code id_token`, `fragment`, nonce sent), signed in as the sandbox source user on the `-99` staff
form, then `bun run oauth:probe --code <code>`. The fragment carried `code`, `id_token`,
`session_state` and `state`. The exchange answered 200 with a refresh token; the access token was
`MindbodyAccountStaff` for `SubscriberId` `-99`; the refresh rotated and kept `UserType`,
`SubscriberId` and `sub`; `/client/clients` returned `TotalResults` 4,514. The front-channel
`id_token` was RS256 with a `kid`, `iss` `https://signin.mindbodyonline.com`, `aud` the client ID
(a string), a 300-second lifetime, the sent nonce, and a `c_hash`; its claims were `amr`, `aud`,
`auth_time`, `c_hash`, `exp`, `iat`, `idp`, `iss`, `nbf`, `nonce`, `sid`, `sub`. It carries no
`UserType` or `SubscriberId`, so the staff and site checks stay on the access token. The server's
`verifyIdToken` (`src/api/oauthSignIn.ts`) accepted it against the published JWKS and refused it
with a wrong nonce, another code and another client ID.

**Finding: cause (1), the client's configuration.**

- Authorize validation happens before anyone signs in, so no user or session state is involved,
  and the refusal is the same without `staff` and `subscriberId`, so site state is not either.
- A staff web sign-in did not change it: refused before and after, a minute apart.
- The client is known and enabled: the same client, redirect and scopes reach the staff form with
  `code id_token`, and complete a sign-in.
- The errors match an IdentityServer client whose only allowed grant is hybrid: `code` (the
  authorization-code grant) and `id_token` (implicit) give `unauthorized_client`; `code token`
  (hybrid, but an access token in the browser) and a hybrid request without a nonce give
  `invalid_request`. An unknown client ID also gives `unauthorized_client`, which is why the
  hybrid acceptance is needed to rule out (3).
- The portal shows a Web client no grant-type setting; the Native client (PKCE) did use `code`
  (2026-12-02). Mindbody's own `Mindbody.Web.Clients` uses `code id_token` with `form_post`
  (2026-11-18, above).

**Consequences.**

- Hosted sign-in sends `response_type=code id_token`, `response_mode=form_post` and a nonce, and
  `/oauth/callback` accepts the identity provider's form POST. Before the code is exchanged, the
  `id_token` is verified: RS256 signature against
  `https://signin.mindbodyonline.com/.well-known/openid-configuration/jwks`, `iss`, `aud` equal to
  the client ID, `exp` (30 s tolerance), `nonce` equal to the one sent, and `c_hash` equal to the
  left half of SHA-256 of the code. The access token's `sub` must equal the `id_token`'s.
- This reverses #190 (#184), which removed the nonce because the `code` flow did not need it. The
  hybrid flow does: Mindbody refuses a hybrid request without a nonce, and OpenID Connect requires
  the client to check it. #184's acceptance criterion "a callback whose id_token nonce does not
  match the started value is refused with 400 and stores nothing" is now the behaviour.
- `form_post` is a cross-site POST from `signin.mindbodyonline.com` to the hosted callback. The
  Cloudflare Access application cookie defaults to `SameSite=None`, which a cross-site POST
  carries; `Lax` or `Strict` would drop it and the callback would answer 401.
- No recovery step is needed: a web sign-in does not change which response types a client may use.

**`form_post` replayed into the server's callback, 2026-12-17 07:58Z (Edge, two fresh sign-ins).**
Nothing is deployed, so the server's own sign-in code (`OAuthSignIn` and `createHttpServer` from
this branch) ran on loopback with a temporary encrypted token store and key, and only Cloudflare
Access stubbed. The identity provider, JWKS, token endpoint and API were the real sandbox.
`/oauth/start` built the authorize request (`code id_token`, `form_post`, nonce, S256), and the
redirect URI was the client's registered `https://oauth.pstmn.io/v1/callback`. Edge signed the
source user in on the `-99` staff form. The browser's POST to Postman was intercepted and aborted
in the browser, so the code never reached Postman, and its exact body and content type were
replayed to the local `/oauth/callback`.

| Item | Observed |
|---|---|
| `/connect/authorize/callback` | 200, `text/html; charset=UTF-8`, 3,179 bytes |
| Form | `method="post"`, `action` the registered redirect URI, no `enctype` (so URL-encoded), two `<script>` tags that submit it, a `<noscript>` submit button |
| Inputs (all hidden) | `code`, `id_token`, `state`, `session_state` |
| Browser POST | `application/x-www-form-urlencoded`, 1,527 bytes; field lengths `code` 66, `id_token` 1,305, `state` 43, `session_state` 76; no percent-encoding or `+` needed |
| Replay 1 | 200 "Mindbody sign-in complete": `id_token` verified, code exchanged, staff and site checks passed |
| Store | one encrypted file; reopened with the key, the caller's record had site `-99`, the client ID, a subject and a refresh token; neither token appears in plain text in the file |
| Replay 2, same body | 400 "Mindbody sign-in link is invalid or expired" (single-use state); still one file |

The temporary store was deleted after each run. The form matches what the callback expects: the
extra `session_state` field is ignored, and the body is about 1.5 KB against the 64 KiB limit. No
code change was needed. The stub tests now include `session_state` so that they post the same
fields Mindbody sends.

`bun run` echoes the command line it runs, so `bun run oauth:probe --code <code>` prints the code.
The code is single use and is spent by that same run, but keep that output out of shared logs.

## Loopback redirect URIs on a Web client (2026-12-17)

Each throwaway Web client was created in the sandbox developer portal, with one redirect URI. It
was deleted after the test, and no client was left behind. The client IDs are not recorded here.

| Redirect URI | Portal form | Server (`POST /Account/CreateAuthClient`) | Sign-in run |
|---|---|---|---|
| `https://profitmarkhk.github.io/MindbodyMCP/oauth/local-callback.html` | accepted | 200, Active | fragment mode: landed on the page with `code`, `id_token`, `state` and `session_state` in the fragment |
| `http://127.0.0.1:8787/callback` | refused: *"URI must use HTTPS over HTTP scheme"* | not sent | none |
| `http://localhost:8787/callback` | refused: same message | not sent | none |
| `https://127.0.0.1:8787/callback` | accepted | 200, Active, stored as entered | see below |
| `https://localhost:8787/callback` | accepted | 200, Active | not run |
| `https://localhost/callback` | accepted | 200, Active | not run |

With `https://127.0.0.1:8787/callback`, sign-ins on the `-99` sandbox ran against a local HTTPS
server with a self-signed certificate. The browser was told to ignore certificate errors.
- `response_mode=fragment`: the browser landed on the local server with all four fields in the
  fragment. `state`, `nonce` and `aud` matched the request.
- `response_mode=form_post`: the local server received an `application/x-www-form-urlencoded` POST
  with the same four fields. `state` and `nonce` matched.

### Without a certificate override (2026-12-17)

These runs used a new throwaway Web client with the redirect `https://127.0.0.1:8787/callback`.
Each was one sandbox sign-in in Edge with certificate checking left on. No code was exchanged, and
the client was deleted afterwards.

| Case | What the user sees | Where the code is |
|---|---|---|
| Nothing listening, fragment mode | *"Hmmm… can't reach this page. 127.0.0.1 refused to connect"* | The identity provider's redirect and the failed navigation entry both hold `code`, `id_token`, `state` and `session_state` in the fragment; `state` matched. The page itself is `chrome-error://chromewebdata/` |
| Self-signed server, fragment mode | *"Your connection isn't private"* (title "Privacy error"), with **Advanced** → *"Continue to 127.0.0.1 (unsafe)"* | Before the click-through, the navigation entry holds the four fragment fields and the server receives nothing. After it, the page loads from the local server and the fragment is intact |
| Self-signed server, `form_post` | The same warning | The server receives nothing before the click-through. After it, the server receives an `application/x-www-form-urlencoded` POST with the four fields, and `state` matched |

So Mindbody's HTTPS-only rule allows a loopback redirect, and the code reaches the browser whatever
listens there.
- With nothing listening, the code is only in the failed URL, which a user can copy and paste back
  (fragment mode only; `form_post` has no URL to copy).
- A local server with a certificate the browser does not trust gets the code only after the user
  clicks past a security warning. That works in both modes, but it teaches users to ignore the
  warning.
- A local server needs a certificate the browser trusts to receive the code without a warning.

## Remaining blockers / next steps

1. ~~Prove the staff OAuth flow end to end on `-99`.~~ Done 2026-12-02 (see above). Still to watch:
   whether OAuth sign-in keeps working while `/usertoken/issue` answers `403 StaffMemberNotFound`.
2. ~~**Prove attribution.**~~ Done on production 2026-12-04 with contact logs (see "Attribution
   test"). Formula notes cannot show it: they name the appointment's staff member.
3. **Give the Web OAuth client a real HTTPS callback** for hosted use. The client exists and gets a
   refresh token on the sandbox and on production (2026-12-11); it still redirects to a public test
   page. Q1 to Q6 are answered on the sandbox (2026-12-10) and on production (2026-12-11, Q5
   2026-12-13). Open: the hosted callback. A hosted
   callback is an infrastructure change, which the beta deployment model rules out until an
   operator approves a hosted channel.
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
  not include it — the discovery document is capability, not entitlement. The portal's scope list
  is not entitlement either: it omits `offline_access` for a Web client too, yet the Web client was
  granted it when it asked (2026-12-08).
- The `PG.ConsumerActivity.Api.*` scopes target a separate Consumer Activity API at
  `/partnergateway/consumeractivity`; they are not a workaround for Public API v6.
- Client ID is a public identifier; client secret (when a Web client is created) and all tokens must
  stay in 1Password/secret storage and never in the repo.
