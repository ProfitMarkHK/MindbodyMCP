# Sandbox beta smoke (read-only)

A tester-laptop smoke test for the one thing the hermetic gates cannot prove:
whether the deployed configuration actually works against the real Mindbody v6
API. It is deliberately **read-only** and sandbox-only.

```bash
op run --env-file .env.op-refs -- ./scripts/beta-smoke.sh --client-id 12345
```

`12345` is any client that exists on the sandbox site. The smoke does not create
records, so it can be run as often as needed.

## What it proves

1. **Credential resolution** — all four `MINDBODY_*` values are present, the
   `SiteId` is `-99`, and no value is still an unresolved `op://` reference.
2. **Auth layers** — `GET /site/activationcode` answers 200, and
   `POST /usertoken/issue` returns a staff usertoken.
3. **Staff-token attachment in the server process** — the smoke starts
   `scripts/dev-sandbox.ts` over STDIO, drives the real MCP server, and performs
   a `getClients` list search. Without an attached token Mindbody answers that
   list with zero rows and HTTP 200, so a non-empty result (containing the
   selected client) is the proof. The by-ID read is only an existence check; it
   works without a token.
4. **Representative read-only tools** — `getSites` identifies `-99`,
   `getLocations` and `getStaff` return non-empty lists, and `getClasses` and
   `getClientVisits` return the expected shape (an empty list is allowed for
   those two).

The smoke runs the [`scripts/mb-auth-check.ts`](../scripts/mb-auth-check.ts)
probe first, so a broken credential layer is named before a server is spawned.

## Prerequisites

- Bun 1.4 or newer and the 1Password CLI (`op`) on `PATH`.
- Access to the sandbox item in 1Password.
- A local `.env.op-refs` containing **only** `op://` references to that item —
  never a value. The file is gitignored.
- The sandbox API key's IP allow-list must include the tester's network. A 403
  from `GET /site/activationcode` is usually this, not a bad key.
- A client ID that exists on the sandbox site.
- Windows: run the `.sh` under Git Bash, not the WSL `bash`, because WSL does
  not inherit the environment that `op run` builds.

The smoke exercises only the `op run --env-file` path. Testers using the
service-account-token path (`launch:sandbox` / `scripts/mcp-launch.ts`) are out
of scope for this check.

## What it does not do

- It never calls a write tool.
- It creates no persistent file, log, or credential. It uses one empty
  temporary directory for the child process and removes it on exit. It does not
  use `scripts/live-e2e.sh`, and `--save` / `--no-load` are not part of this
  path ([issue #95](https://github.com/ProfitMarkHK/MindbodyMCP/issues/95)).
- It never runs against a site other than `-99`; `scripts/dev-sandbox.ts`
  refuses any other SiteId.
- It does not replace the opt-in live tier in
  [`tests/live/README.md`](../tests/live/README.md), which writes sandbox
  records and needs separate explicit approval.

## Output and exit codes

A successful run ends with:

```
BETA_SMOKE_RESULT steps=9 failures=0 site=-99 client=12345
```

The steps are the credential probe plus the eight `runSmokeChecks` steps.

- `0` — every step passed.
- `1` — the credential probe failed (bad API key or source credentials), or
  a tool or staff-token step failed.
- `2` — a usage or configuration refusal: unresolved `op://` reference,
  non-sandbox SiteId, missing client, or a client that is not on this site.

Every `ok` / `FAIL` line names the layer that produced it. The probe and the
smoke never print credential values or client names.

## Why the client search uses one name part

On 2026-12-01 the sandbox returned 4,469 clients from an unfiltered
`GET /client/clients`, but `SearchText` with the full name `"First Last"`
returned zero rows while the first name returned the client. The URL encoding
made no difference. A full-name search is therefore a false negative for this
API, and both this smoke and `scripts/mb-auth-check.sh` search by the first name,
falling back to the last name when the first is blank.

## Beta deployment model

**The beta is per-laptop and sandbox-only.** Each participant runs their own
process against site `-99`, with credentials resolved on that machine. The
hosted shared instance is not a beta channel.

- Use `bun run launch:sandbox` for STDIO clients. It pins the site to `-99`
  through `scripts/dev-sandbox.ts` and keeps the 1Password service account token
  out of the server's environment ([`docs/SECRETS.md`](SECRETS.md)).
- The loopback sidecar is allowed only on a personal machine, with its default
  sandbox profile. It runs `op run`, which passes its whole environment to the
  server. It is not a team service: never bind it beyond `127.0.0.1` or drop
  the Host check.
- Do not deploy, reconfigure or add infrastructure for a hosted beta without
  explicit approval. The hosted setup in [`docs/RAILWAY.md`](RAILWAY.md) is not
  part of the beta.

What the beta does not give:

- **No per-person attribution.** Every participant acts as the studio's one Mindbody
  source login; Mindbody records show that login, not the person.
- **No credential isolation.** The `-99` pin is a server guard, not a
  credential boundary. Mindbody does not issue per-environment keys, so a
  sandbox API key may also be accepted by the live site, and a participant
  holding the resolved values can call the raw API off-box. Never describe the
  pin as isolation or claim production data is unreachable from a participant's
  machine. The operator accepts this risk and says so when distributing
  credentials; a sandbox key the live site refuses is preferable when one can
  be issued.
- **No private data.** The `-99` sandbox is shared. Writes there are test
  fixtures: use `test: true` where a tool exposes it, and assume `addClient`
  and `purchaseContract` commit.

Production credentials (`launch:prod`, the sidecar `prod` profile, `dev`,
`start:*`) are not used in this sandbox beta. Read-only production access is a
separate channel with its own approval: the read-only production configuration
in [`docs/RAILWAY.md`](RAILWAY.md#read-only-mode), which still needs caller
restrictions, least-privilege production read access, a credential policy,
explicit approval and a production verification run before anyone uses it.

The server is read-only by default; `launch:sandbox`, `dev:sandbox` and the
sandbox sidecar set `MCP_READ_ONLY=false` unless it is already set, so sandbox
writes keep working. Set `MCP_READ_ONLY=true` to run the sandbox read-only.

When a participant leaves, revoke their service account token and rotate the
Mindbody fields.

The beta becomes hosted only when a hosted channel can name the actor in
Mindbody records (per-user Mindbody credentials mapped from an authenticated
identity), read and write permissions are separated, the sign-in flow is
verified with the intended clients, and an operator approves it.

## Approved separately: one read-only container beside an OpenWork worker

The operator approved one hosted deployment on 2026-12-26, against the live site and
read-only: a container on Lissome's own server that serves the agents in one OpenWork group
worker. It is not part of the sandbox beta. It is allowed only while all of these hold:

- `MCP_READ_ONLY` is unset or `true`. No launcher or flag that turns writes on is used.
- `MINDBODY_RESTRICT_TO_CONFIGURED_SITE=true`, with `MINDBODY_SITE_ID` set to the one
  approved site.
- It runs `MINDBODY_DEPLOYMENT=local` with `MINDBODY_CREDENTIAL=shared` over HTTP on
  `127.0.0.1`, inside the worker's network namespace, with the Host check on. No port is
  published and no public hostname points at it.
- The values come from Azure Key Vault and reach the container as plain variables. They are
  in no env file, compose file or client config, and the worker's agents cannot read them.
  They change by updating the vault and recreating the container.
- The worker's sign-in policy names each person who may open it.
- A verification run that only reads passes before staff use it.

This is how it meets the list in [`docs/RAILWAY.md`](RAILWAY.md#read-only-mode). Two limits
remain and the operator accepts them. The source login may be able to write if it is used
outside this server, because the guard does not reduce the login's own permissions. Every
caller acts as that one login, so Mindbody records do not show the person.
