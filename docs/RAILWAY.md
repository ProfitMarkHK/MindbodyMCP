# Hosting on Railway (per-person sign-in, scale to zero)

One Railway service runs the server over Streamable HTTP (`/mcp`). Cloudflare
Access (Google Workspace sign-in) decides who can connect; the server verifies the
JWT Access forwards and refuses to start without `CF_ACCESS_TEAM_DOMAIN` and
`CF_ACCESS_AUD`. Each person then signs in with their own Mindbody staff login
at `/oauth/start`, and their tool calls run with that login's Mindbody permissions.
Until they sign in, Mindbody tool calls are refused. Callers share the API key;
the server has no Mindbody login of its own.

The SSE transport is not removed: it remains available for self-hosted
deployments (see the README and `docs/SSE_DEPLOYMENT.md`). This document covers
only the HTTP transport and Railway.

## Why it costs almost nothing idle

- **Serverless (App Sleeping).** `.railway/railway.ts` sets `deploy.sleepApplication`. Railway
  treats a service as idle when it sends no outbound packets for about 5 minutes
  and sleeps it; the next request wakes it. The first request after a sleep can
  return a 502 or be slow, so a client may need to retry once.
- **Anything the service sends counts as outbound traffic, including 401s and
  `/health` replies to scanners.** Railway does not measure inbound requests, but
  its responses are outbound. A publicly reachable `*.up.railway.app` origin can
  therefore be kept awake by internet scanners. Serve only the Cloudflare-proxied
  hostname and remove the Railway-generated domain (below). Then Cloudflare Access
  answers unauthenticated traffic at its edge and only authenticated requests wake
  the service.
- The HTTP transport is stateless: no sessions, no outbound calls while idle, no
  heartbeat. Do not add telemetry or a keep-alive, or the service never sleeps.
  (The 5-minute cache sweep timer sends no packets and does not matter.)
- Static outbound IPs keep a service awake; leave that feature off.
- Sleep or restart loses only in-memory caches, which are re-fetched on demand, and any
  sign-in still in progress, which the caller starts again. A signed-in caller's token is
  kept on the volume (see
  [Per-user token store and App Sleeping](#per-user-token-store-and-app-sleeping)), so a restart
  or deploy with the same volume does not force a new sign-in. That it survives App Sleeping
  on Railway is not yet verified.
- **Deploys and restarts drain.** On SIGTERM the server stops accepting new
  connections and lets in-flight requests (a checkout, a booking) finish for up to
  25 s (`SHUTDOWN_GRACE_MS`) before cutting them, because a write dropped
  mid-flight can leave Mindbody committed while the client sees a failure and
  retries. `.railway/railway.ts` sets `drainingSeconds: 30` to match; keep it above
  25 (`tests/railway-config.test.ts` checks this). The server destroys the
  remaining sockets itself at the cut: under Bun 1.4.0, `closeAllConnections()`
  does not cut a request whose handler has not answered.
- `/health` is unauthenticated and answers any Host header, because Railway's
  healthcheck sends its own Host. It returns only status, name, version and
  transport.

## Deploy

1. New Railway project with a service named `mindbody-mcp` (it builds `Dockerfile`;
   Railway injects `PORT`, which wins over `MCP_PORT`).
2. Variables: `MINDBODY_API_KEY`, `MINDBODY_SITE_ID`, plus the Cloudflare
   variables below. The image sets `MINDBODY_DEPLOYMENT=remote` and
   `MINDBODY_CREDENTIAL=oauth`, the only combination a remote server allows, so
   it never reads `MINDBODY_SOURCE_NAME` or `MINDBODY_SOURCE_PASSWORD`; step 5 is
   required. Start on the `-99` sandbox. Do not import `.env.example` wholesale.
3. Apply the service settings with `railway link`, then `railway config plan` and
   `railway config apply` (needs `bun install` for the `railway` dev dependency).
   `.railway/railway.ts` sets the `/health` healthcheck, App Sleeping, the 30 s drain
   and the restart policy; it manages no variables or domains. Railway ignores
   `railway.json` for new services and stops reading it on 2026-12-01, so do not
   add one. Check that the settings took: `railway status --json` shows
   `sleepApplication`, `drainingSeconds` and `healthcheckPath` on the latest
   deployment.
4. Pricing map: attach a volume at e.g. `/data`, set `MINDBODY_PRICING_MAP_DIR=/data`,
   and set `RAILWAY_RUN_UID=0` (the image runs as non-root). Run one replica.
   Whether a volume works with Serverless is not confirmed; test a sleep/wake cycle.
5. Per-user token store and sign-in (required: the image runs remote + oauth): on
   the same volume, set `MINDBODY_TOKEN_STORE_DIR` to a directory there (for
   example `/data/tokens`), `MINDBODY_TOKEN_STORE_KEY` (base64, 32 bytes;
   generate it once with `openssl rand -base64 32` and keep it in 1Password),
   `MINDBODY_OAUTH_CLIENT_ID` (the Web OAuth client's public ID),
   `MINDBODY_OAUTH_CLIENT_SECRET` (that client's secret; never logged) and
   `MINDBODY_OAUTH_REDIRECT_URI=https://<hostname>/oauth/callback` (the URL
   registered on the client). Run one replica, as for the pricing map.

## Per-user token store and App Sleeping

Remote + oauth (`MINDBODY_DEPLOYMENT=remote`, `MINDBODY_CREDENTIAL=oauth`) keeps each caller's Mindbody token in one
AES-256-GCM-encrypted file under `MINDBODY_TOKEN_STORE_DIR`, named by a hash of
`(site, sub)` and carrying the OAuth client ID and every caller who shares that
staff login. The volume is what makes a sign-in survive App Sleeping, a restart
or a deploy; without it every caller signs in again after each one. A record that
cannot be decrypted or parsed (a rotated key, a truncated file) is removed and
read as absent, so the caller gets the sign-in message instead of a crashed
server. A changed `MINDBODY_OAUTH_CLIENT_ID` makes every record miss; the server
reports that as a mass sign-out, not as a caller who never signed in.

A record file the disk refuses to read (an I/O error, a permission fault, too many
open files) is kept, not removed, and the server sends no token from it. The server
cannot tell whose sign-in is in it, so one such file affects these people:

- **Anyone whose own record can still be read** is not affected, unless they sign in again with
  the staff login the unreadable file belongs to.
- **Everyone else, including a person who has never signed in**, is told to sign in,
  and then cannot: every sign-in and sign-out fails and changes nothing. Storing a
  second record could later bring back an old staff login, so the server refuses.

Each failed sign-in or sign-out logs one `[auth]` line with the file name and the
error code. Reads log one line each time a file becomes unreadable. To recover,
make the named file in `MINDBODY_TOKEN_STORE_DIR` readable again, or remove it;
removing it signs out only the people who share that record. No restart is needed.

A caller signs in at `https://<hostname>/oauth/start`, behind the same
Cloudflare Access application as `/mcp`. The route redirects to Mindbody's staff
sign-in for `MINDBODY_SITE_ID` with `response_type=code id_token` and
`response_mode=form_post`, the only flow the Web client accepts. The identity
provider posts the code and an `id_token` to `/oauth/callback`, which verifies the
`id_token` (signature, issuer, audience, expiry, nonce and `c_hash`), exchanges the
code and stores the token for the caller's Access email, after checking that the
token is a staff token for this site. That POST is cross-site, so leave the Access
application's cookie at `SameSite=None` (the default): with `Lax` or `Strict` the
browser drops the Access cookie and the callback answers 401. `MINDBODY_OAUTH_REDIRECT_URI` must be exactly the callback
URL registered on the Web OAuth client. Both routes answer 404 when the auth mode
is `shared`.

**One instance, one writer.** The store assumes exactly one server replica and no
other process (a laptop CLI, a second worker) sharing the same record. The
per-caller refresh lock is process-local, so two replicas could refresh one
caller at the same time. Cross-process locking or compare-and-swap is #181.

**Accepted risks.**

- The refresh token is a long-lived bearer credential. A second use of an old
  refresh token is accepted (measured), so theft is silent and does not revoke
  the chain. The trust boundary is the volume file plus the platform-held key.
  An operator can remove one person's record (see [Removing a person](#removing-a-person)).
- Losing or replacing the volume, or rotating the key, signs every user out at
  once. A changed OAuth client ID does the same. That is by design: the record is
  then unreadable or unusable rather than half-trusted.

**Manual check owed (#167): not yet run.** On a real Railway service with the
volume attached and App Sleeping on, a record written before a sleep must still
be read after the wake. Whether volumes and sleeping work together is exactly
what this check decides; until it is recorded here with its date and result,
treat the persistence as unverified on Railway.

## Removing a person

Revoking someone in Cloudflare Access stops them reaching the server, but their
Mindbody token stays on the volume until it is removed. Two steps, in this order:

1. **Cloudflare Access first.** Remove the person from the Access policy, or
   revoke their session, so they cannot reach `/mcp` or sign in again at
   `/oauth/start`.
2. **Then remove the stored token** with the operator script, from inside the
   service where the volume is mounted:

   ```bash
   railway ssh --service mindbody-mcp -- bun run scripts/token-store-admin.ts --list
   railway ssh --service mindbody-mcp -- bun run scripts/token-store-admin.ts person@example.com
   ```

   `--list` prints one line per stored caller, `email<TAB>expiry`, and never a
   token or refresh token. The email form removes that person's record, or just
   their entry when they share one staff login with someone else, and prints
   whether a record was removed. An email with no record prints
   `no record found …` and exits 0. A record file that cannot be deleted exits
   non-zero and names the error: that person is still signed in. The script reads `MINDBODY_TOKEN_STORE_DIR`
   and `MINDBODY_TOKEN_STORE_KEY` from the service environment exactly as the
   server does; a wrong key exits non-zero without changing any file.

   A running server notices on its next read: the removed caller is treated as
   unsigned and gets the sign-in message, with no restart. Run the script while
   the service is idle (it sleeps after about five minutes without traffic) to
   respect the one-writer rule above.

Removing the stored token only deletes this server's copy; it does not revoke it
at Mindbody's identity provider, so the person can still use Mindbody elsewhere.
Revoking the token itself is a follow-up.

## Cloudflare Access with Google Workspace

Cloudflare does the Google Workspace sign-in and the MCP OAuth flow; the server only verifies the
`Cf-Access-Jwt-Assertion` JWT (RS256, issuer, AUD and expiry checked) in
`src/httpServer.ts`.

1. Put a hostname on Cloudflare (proxied/orange cloud) and add it as a custom
   domain on the Railway service.
2. Zero Trust: add Google as a login method (Google Workspace OAuth client).
3. Create a self-hosted Access application for that hostname. Policy: allow emails
   ending in `@yourdomain`. Enable **Managed OAuth** under Advanced settings, so
   MCP clients get a standard OAuth flow instead of a browser redirect. A
   remote server needs an Access JWT that carries an email: it answers `403` to an
   otherwise valid JWT with no email, which includes service-token JWTs.
4. Copy the application's AUD tag. Set on Railway:
   `CF_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com`, `CF_ACCESS_AUD=<tag>`,
   `MCP_ALLOWED_HOSTS=<your hostname>`.
5. **Remove the Railway-generated `*.up.railway.app` domain.** Until then the origin
   is reachable directly: `/health` answers 200 and `/mcp` answers 403 (its Host is
   not in `MCP_ALLOWED_HOSTS`), and those replies can keep the service awake.
6. Connect a client to `https://<hostname>/mcp`.

Verified on 2026-11-17 against a throwaway Railway project, a test hostname and the
`-99` sandbox: the `/health` healthcheck, the SIGTERM drain, App Sleeping (asleep
after about 5 idle minutes; the first request woke it with a 200 in about 2 s),
Cloudflare Access
refusing requests without credentials (403 at the edge, `/health` included), and a
service token reaching `initialize`, `tools/list` and `getSites`. Service-token JWTs
carry `common_name` (the token's client ID), which the server logs.
This records the setup of that date; a remote server now refuses service tokens (step 3).

Not verified: that claude.ai connectors complete Access's Managed OAuth flow
(Cloudflare documents it for AI agents and CLIs generally), and Google Workspace
sign-in. Test both before rolling out. Cloudflare's proxy times out requests after
roughly 100 s (HTTP 524), which a very large `getSales` range could hit.

## Local use

```bash
MCP_ALLOW_UNAUTHENTICATED=true bun run src/index.ts --transport http
```

This binds 127.0.0.1 only, rejects requests with a non-loopback Host header, and
cannot be combined with the Cloudflare variables. It acts as whatever Mindbody
credentials are in the environment, so do not use it with production credentials
on a shared machine.

## Read-only mode

The server starts read-only unless told otherwise: write tools are hidden and
rejected, and only `GET`, `HEAD` and `OPTIONS` reach Mindbody, plus the internal
`POST /usertoken/issue` and `/usertoken/renew`. Unset or empty `MCP_READ_ONLY`
means read-only for every site, so a Railway deployment is read-only with no
setting. `MCP_READ_ONLY=true|1|false|0` overrides the default; any other value
refuses startup. Inbound `POST /mcp` still works; only write tool calls are
refused.

For a read-only production beta, do not set `MCP_READ_ONLY=false`, and do not
use `--allow-writes`, `--confirm-prod-writes` or any production write test.
A production write test is a separate, explicitly approved step with safe test
records, run as `bun run launch:prod --allow-writes --confirm-prod-writes` (each
flag requires the other).

Read-only production access is not approved by this setting alone. Before it is
offered, it needs:

- inbound caller restrictions (the Cloudflare Access policy above) naming only
  the intended testers;
- least-privilege production read access; a Mindbody staff login that cannot
  write is recommended where one is available, since the server's guard does
  not reduce what the credential itself may do elsewhere;
- a production credential policy: who holds the values, where they are
  injected, and when they are rotated;
- explicit approval of the deployment;
- a production verification run that exercises reads only.

## Limits

- Each caller acts as their own Mindbody staff login, so Mindbody records show
  that person. In read-only mode the server blocks its own writes, so callers can
  only read. In read-write mode any caller Cloudflare Access admits, once signed
  in, can check out and cancel within their own Mindbody permissions.
- Revoke a person's access in Cloudflare Access (policy or session), then remove
  their stored token (see [Removing a person](#removing-a-person)).
