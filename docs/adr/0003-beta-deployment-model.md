# Beta deployment model: per-laptop sandbox, not a hosted shared login

## Status

Accepted. Recording date 2026-11-30. Beta-readiness decision (CONDITION 4).

## Context

The beta has two candidate ways to give a person MCP access. Neither gives the
server a per-person Mindbody identity: in both cases Mindbody records show the
source login, not the person.

- A local process: `bun run launch:sandbox` (STDIO) or the loopback sidecar. Both
  pin the site to `-99` through `scripts/dev-sandbox.ts`. The launcher resolves
  `op://` pointers with one `op inject` and keeps the 1Password service account
  token (SAT) out of the server's environment
  ([`docs/SECRETS.md`](../SECRETS.md)). The sidecar instead runs `op run`, which
  passes its whole environment to the server, including any SAT it needed; it
  reads `.env.op-refs` and assumes the desktop 1Password integration in
  background mode
  ([`AGENTS.md#local-sidecar-dev-only`](../../AGENTS.md#local-sidecar-dev-only),
  [`scripts/mcp-sidecar.sh`](../../scripts/mcp-sidecar.sh)).
- A hosted Streamable HTTP service: one Railway process behind Cloudflare
  Access. Access authenticates people; the server only verifies the forwarded
  JWT (issuer, audience, expiry, RS256). Every caller acts as the studio's one
  Mindbody login, with the same permissions, including checkout and cancel.
  Revocation happens at the Access edge, not in Mindbody
  ([`docs/RAILWAY.md#limits`](../RAILWAY.md#limits)).

The site pin is a server guard, not a credential boundary. Mindbody does not
issue per-environment keys, so the sandbox item's API key may also be accepted
by the live site
([`AGENTS.md#environment-variables`](../../AGENTS.md#environment-variables)).
A participant holding the resolved values can call the raw API off-box. The raw
API can also return empty `200` collections without a staff usertoken, so this
server fails closed: every request goes through
`mindbodyAuth.getAuthHeaders()` and the tool call fails if the token cannot be
issued. That protects against silent empty data, not against attribution.

`addClient` and `purchaseContract` have no dry run; `checkoutShoppingCart`
exposes `test: true` as a dry run
([`src/index.ts`](../../src/index.ts), [`src/tools/salesCheckout.ts`](../../src/tools/salesCheckout.ts)).
The `-99` sandbox is shared and its data is not private. The 2000 req/hour
Mindbody limit is per key and site; caches are per process, so a hosted fan-out
shares the cache but not a larger quota. Cloudflare's Managed OAuth and Google
Workspace sign-in are documented as unverified for MCP client connectors
([`docs/RAILWAY.md#cloudflare-access-with-google-workspace`](../RAILWAY.md#cloudflare-access-with-google-workspace)).

## Decision

**The beta is per-laptop and sandbox-only. Each participant runs their own
process against site `-99`, with credentials resolved on that machine. The
hosted shared instance is not a beta channel.**

Use `bun run launch:sandbox` for STDIO clients. The loopback sidecar is allowed
only on a personal machine with its default sandbox profile and `.env.op-refs`;
it is not a team service. Do not deploy, reconfigure or add infrastructure for a
hosted beta without explicit approval; this decision makes no hosted change.

The beta accepts that participants are trusted with credentials that may reach
the live site. Do not describe the `-99` pin as credential isolation, or claim
that production data is unreachable from a participant's machine.

| Safe in beta | Not safe in beta |
|---|---|
| `launch:sandbox` on a personal machine, with the site pin in force and the SAT held in that machine's OS store. The loopback sidecar on a personal machine is permitted with the understanding that `op run` passes its environment to the child. | A hosted shared instance as the beta channel: network-reachable, one Mindbody login with no per-person attribution, and it requires an infrastructure change without approval. |
| `MINDBODY_*` values resolved locally from 1Password; ref files hold pointers only. The launcher keeps the SAT out of the server. | Production credentials (`launch:prod`, the sidecar `prod` profile, `dev`, `start:*`) in beta, especially on a shared machine. |
| Read-only exploration on `-99`. Writes there are test-fixture writes: use `test: true` where exposed, assume `addClient` and `purchaseContract` commit, and draw no actor-sensitive conclusions from Mindbody records. | Checkout, cancel or any other write on the hosted shared login, or any write whose actor must be identified. |
| Stopping the sidecar when finished; revoking a SAT and rotating Mindbody fields when a participant leaves. | Treating the `-99` pin as credential isolation, or assuming a participant cannot use the resolved key against the live site off-box. |
| Using a sandbox API key that the live site does not accept, if the operator can issue one. | Binding beyond `127.0.0.1`, dropping the Host check, or presenting the unauthenticated loopback sidecar as a team service. |
| | Treating Cloudflare Access as in-server authorization, or assuming its Managed OAuth and Google sign-in flows work with the intended clients before verification. |

## Consequences

Every participant needs a checkout, a 1Password sandbox item and local 1Password
access. There is no central URL and no single support path. Credentials are
copied to N laptops instead of one hosted process, but the beta creates no new
network-reachable endpoint and no hosted infrastructure change.

Neither model attributes actions to a person in Mindbody. The local model does
not fix that; it avoids adding a shared, network-facing login to the beta. The
operator accepts the residual risk that a sandbox key may reach the live site,
and says so when distributing credentials.

The hosted setup documented in [`docs/RAILWAY.md`](../RAILWAY.md) is unchanged by
this decision. Its throwaway `-99` verification is outside the beta; if it is
used, revoke Access sessions there, which still says nothing about Mindbody
attribution.

## When this changes

This decision stops being right when a hosted channel can name the actor and an
operator approves it.

- The server maps an authenticated Access identity to distinct Mindbody
  credentials, or Mindbody issues per-user tokens, and the actor appears in the
  records that matter.
- Read and write permissions are separated, the Managed OAuth and Google
  sign-in flows are verified with the intended clients, and writes have a dry
  run or documented rollback where they matter.
- Credential isolation and a shared rate budget are agreed.

When those hold, write the next ADR and mark this one superseded. Do not change
hosted infrastructure before that decision.
