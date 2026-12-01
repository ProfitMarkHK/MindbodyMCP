# Quality gates for MindbodyMCP

The single source of truth for what **done-done** means in this project. Any
team member should be able to run these checks and know the answer. Keep this
file in sync with the tooling. An out-of-date checklist is a bug.

## Run everything

```bash
bun run check
```

`bun run check` runs [`scripts/check.ts`](../scripts/check.ts), which picks the
right `bash` for the host and then runs
[`scripts/check-gates.sh`](../scripts/check-gates.sh). It runs every automated
gate and exits non-zero on any automated failure, so it also works in the
pre-commit hook and in local or remote automation.

The same command works from PowerShell, cmd, Git Bash, Linux and macOS. On
Windows the launcher uses Git Bash, never `C:\Windows\System32\bash.exe`: that
is the WSL launcher, which runs the script in a Linux distro with no bun. Set
`CHECK_BASH` to override the bash it picks. Inside WSL, run `bun run check` from
a WSL shell with bun and the dependencies installed in WSL (the launcher then
uses WSL's own `bash`); a Windows checkout and its `node_modules` cannot be
shared with WSL.

Local enforcement is the enforcement point. The runner is installed as a
pre-commit hook with one command per clone:

```bash
git config core.hooksPath .githooks
```

The repo's `prepare` script runs that command, so `bun install` sets it on a
fresh clone without anyone typing it. It is idempotent (`git config` overwrites
one key). It acts only when the package root has its own `.git` (a directory in
a clone, a file in a linked worktree), so it does nothing in a source copy with
no `.git`, and never touches the config of a repository that merely contains
this package. A missing or failing `git` does not fail the install.
`core.hooksPath` is repo-local config and is **not** copied by a clone, which is
exactly why the `prepare` script exists; run the command by hand if you ever
install with `--ignore-scripts`. The path is relative, so git resolves it
against each worktree's own root.

`prepare` is inline JavaScript (`node -e`) rather than shell syntax because it
has to run under Bun's own shell on Windows, `cmd.exe` under npm and `sh`
elsewhere. Bun's shell rejects `>/dev/null 2>&1` at parse time, which failed
every `bun install` on Windows. `tests/prepare-script.test.ts` runs the script
under Bun's shell on every platform, so Linux CI catches a return of that class
of error. It does not cover `cmd.exe`.

The hook file itself is committed at [`.githooks/pre-commit`](../.githooks/pre-commit),
so it survives a fresh clone and needs no dependency install. It is wired with
`core.hooksPath` rather than `husky` on purpose: husky would add a devDependency
and a post-install step for a repo that deliberately has no tooling beyond
Bun and TypeScript, and `core.hooksPath` is a single local `git config` line
that needs no network access. Enforcement is local by design; the GitHub Actions
workflow in `.github/workflows/ci.yml` is not the enforcement mechanism for
these gates and is out of scope for this checklist.

The hook execs `scripts/check-gates.sh`, so the runner is the only place a gate
is wired and nothing is duplicated between hook and runner. It runs the whole
suite on every commit; a warm run measured **13.7s wall** on 2026-10-18 (Gate 8
alone is ~1.5s), which is why it is deliberately not split into a faster hook:
a second entry point would be a second source of truth, and the suite is cheap
enough that the trade buys nothing. It is the same command as `bun run check`,
so nothing a commit passes can fail a manual check and vice versa.

**Documentation-only commits skip the hook.** When every staged file is a
`*.md` file or `LICENSE`, the hook prints a notice and exits 0 without running
the gates. No automated gate reads those files (the secret scan already
excludes `*.md`), so the gates would only re-test unchanged code. "Docs" means
those files only, not the `docs/` directory: Gates 13 and 16 read
`docs/openapi.json`, so a commit that touches it runs the full suite. A commit
that mixes docs with any other file runs the full suite. The skip lives only in
the hook and CI; `bun run check` always runs everything, and Gate 5
(documentation review) still applies to a docs-only change.

CI follows the same rule. The workflow in `.github/workflows/ci.yml` always
starts. Its first job, `changes`, runs
[`scripts/ci-code-changed.sh`](../scripts/ci-code-changed.sh), which diffs the
PR against its base (or a push against its previous tip) and prints
`code=false` only when every changed file is `*.md` or `LICENSE`. Every other
job has `needs: changes` and `if: needs.changes.outputs.code == 'true'`, so on
a docs-only change they are skipped. The skip is deliberately a job-level `if`
and not a trigger-level `paths-ignore`: a skipped job reports a result and
counts as passing a required status check, while a workflow that never starts
leaves a required check pending forever. The script errs toward running: a new
branch (all-zero previous sha), an unknown sha or a failed diff all print
`code=true`. One caveat if you make checks required: a matrix job skipped this
way (`Test with Node.js`) reports a single unexpanded check, not one per Node
version, so require that name rather than the per-version names.

`bun run build` writes to `dist/`, which is gitignored. The runner prints it in
its output so the side effect is never a surprise.

## Gates

| # | Gate | State | Command / note |
|---|------|-------|----------------|
| 1 | All tests pass | applies | `bun test` — every test passes, 0 failing, exits **0**. (Deliberately no test/file count here: it went stale on nearly every change, so read it from the run.) `bunfig.toml` sets `[test] root = "./tests"`, so discovery never walks nested worktrees or scratch checkouts in the repo root (Bun ignores `.gitignore` for discovery) — see gate 1 below. It also sets `[test] coverageThreshold = 0.10`, read by Bun 1.4.0 as a **fraction** (0.0–1.0) enforced **per file against both % Funcs and % Lines**, not against the aggregate row; the worst file is `src/api/auth.ts` at 16.67% funcs / 11.25% lines. **Read the units before changing that number** — see gate 1 below. |
| 2 | End-to-end / acceptance tests pass | applies | `bun test tests/e2e-mcp-server.test.ts` — 0 failing, ~2s. Spawns the real `src/index.ts` as a STDIO subprocess, speaks real MCP JSON-RPC (`initialize`, `tools/list`, `tools/call`) to it over stdin/stdout, and points it at a local stub Mindbody API via `MINDBODY_API_URL`. Run by the runner as part of Gate 1's single `bun test` invocation; see Gate 2 below. |
| 3 | Linters / formatters / static analysis pass (incl. complexity ≤ 10, tests excluded) | **partial** | `bun run lint` (`oxlint --deny-warnings src tests scripts`, default rules) — exits 0. Run by the runner and by CI. No formatter and no complexity budget yet: see 3a and 3b below. |
| 4 | New code covered by non-trivial tests | applies | manual review — the change's tests must exercise real logic paths, assert on outputs or state, and cover error paths, not just "returns without error". |
| 5 | Documentation updated | applies | manual review — `README.md`, `Claude.md`, `AGENTS.md`, and `docs/` (notably `docs/quality-gates.md`) stay in sync with the change. |
| 6 | Type checking passes | applies | `bun run typecheck` (`tsc --noEmit`) — currently exits 0. Run by the runner. |
| 7 | Build / compile succeeds | applies | `bun run build` (`tsc && chmod +x dist/index.js`) — currently exits 0, writes gitignored `dist/`. Run by the runner. |
| 8 | Security / secrets checks pass | applies | `npm audit --audit-level=moderate` → **found 0 vulnerabilities** (exit 0), plus the fail-closed secret scan below. The audit was verified green 2026-10-15; the secret scan passed on 2026-10-17 (see Gate 8). **The secret scan half is wired into the runner and runs on every `bun run check` and every commit** — `bash scripts/secret-scan.sh .`, then an index-only guard that refuses a staged `.env*` file. The scan prints filenames only and fails closed. `npm audit` stays CI-only: it needs the registry, and a pre-commit hook must not depend on the network. |
| 9 | Change reviewed | applies | manual — peer review via `.github/PULL_REQUEST_TEMPLATE.md`. Never a gate that always passes. |
| 10 | Tracker / ticket reconciled | **no-op** | This project uses GitHub Issues, not Jira (`.github/ISSUE_TEMPLATE/`, `docs/agents/issue-tracker.md`). There is no Jira integration to reconcile, so the Jira-specific part of this gate does not apply. Reconciling the GitHub Issue remains manual. |
| 11 | Implementation aligns with functional & technical specs | applies | manual review against [`docs/ARCHITECTURE.md`](ARCHITECTURE.md), [`docs/API.md`](API.md), and the OpenAPI spec [`docs/openapi.json`](openapi.json). Note `tests/classManagement.test.ts` already validates tool calls against `docs/openapi.json` at runtime. `bun run spec:coverage` lists which spec paths the tools reach and which they do not (informational, see below Gate 13). **Spec provenance:** `docs/openapi.json` is the Mindbody public API v6 Swagger 2.0 export, fetched **unauthenticated** from `https://api.mindbodyonline.com/public/v6/swagger/doc` — the same URL `scripts/update-spec.ts` already uses. It is not a rare hand-supplied artifact: it is served publicly and matches the stored file byte for byte, so it is always recoverable by running `bun run spec:update`. That command fetches, refreshes **both** `docs/openapi.json` and `docs/openapi.lock`, and verifies the result. The file's SHA-256 is pinned in `docs/openapi.lock` (`970ffa101a254868290056081b062ee128c74b04d880190aa1605bfbb0068941`) and is enforced offline by Gate 16. The spec is **pinned, not auto-followed** — see the drift policy under Gate 16. |
| 12 | Agent skill structure validates | **retired** | **Retired 2026-11-22 — the skills it validated are no longer vendored in this repo.** `.agents/skills/` (stale vendored skills) was removed; skills now come from a machine-level install at `E:\.agents\skills`, inherited by every project via the `skills` array in `~/.config/opencode/opencode.jsonc`. Retained analysis in case skills are ever re-vendored: see gate 12 below. |
| 13 | Mandatory pagination | applies | `bun test tests/pagination-gate.test.ts` — static scan of `src/**/*.ts` against `docs/openapi.json`: every GET endpoint the spec paginates (`request.limit` + `request.offset`) must be called through `fetchAllPages` (`src/api/client.ts`). Every GET call site under `src/` and `scripts/` is scanned (shell and PowerShell scripts are held to "no network client", rule 6), 0 violations; the suite prints the live `GATE13_PAGINATION_RESULT sites=N violations=0` line, so read N from the run rather than from this table. **No allowlist.** Run by the runner as part of Gate 1's `bun test` and derived from its `GATE13_PAGINATION_RESULT` line, fail-closed; see Gate 13 below. Gate 13 reads the spec, so Gate 16 runs before it. |
| 16 | OpenAPI spec integrity | applies | `sha256` of [`docs/openapi.json`](openapi.json) must equal the value pinned in [`docs/openapi.lock`](openapi.lock). **Offline, no network, no credentials**, ~1s. Runs **second, right after Gate 8's two parts and before Gate 1** — see the positioning rationale under Gate 16. Fail-closed on four conditions (missing spec, missing lock, unparseable digest, mismatch), never skip, and the failure message names both digests and points at `bun run spec:update`. |

State legend: **applies** (must pass), **no-op** (does not apply, reason
given), **gap** (should apply but not yet possible, tracked as work).

## No-ops and gaps

State every no-op and gap here with its reason, so a reader can tell "checked
and not needed" from "forgotten":

- **Gate 1 — coverage threshold (applies, passes; read the units).**
  `bunfig.toml` sets `[test] coverageThreshold = 0.10` with `coverage = true`,
  and `bun test` now exits **0** (0 fail). Four facts a reader must
  have before touching that number:

  - **Units — the trap.** Bun 1.4.0 reads the value as a **fraction (0.0–1.0)**,
    not a percentage, and enforces it **per file**, not against the aggregate
    `All files` row. The previous value of `80` therefore meant **8000%**: a
    gate that **no run could ever satisfy**. It was **dead, not strict**. Anyone
    who reads `40` or `80` in an older copy of this file and types it back in
    has set a value that cannot pass.
  - **Both columns, not only % Funcs.** A single number sets the threshold for
    **% Funcs and % Lines alike**, and either column can trip it. Observed
    2026-10-17: with every file above 10% funcs, `bun test` still exited 1
    (0 tests failing) because one file
    sat at 16.33% funcs but **7.10% lines**. Bun prints no message naming the
    file; the runner reports the exit as a probable threshold breach, and the
    reader must find the row below 10% in *either* column. An earlier version of
    this entry said "% Funcs" only, which is why that failure was a surprise.
    Any file a test imports is in the table, including files outside `src/`.
  - **What actually changed.** The threshold is `0.10`, which was the measured
    per-file floor when it was set (`src/api/client.ts`, 10.00% funcs). It is
    still green today, but it is no longer the floor: the lowest file is now
    `src/api/auth.ts` at 16.67% funcs. **Setting it to `0.10` was a lowering of the
    bar, NOT a coverage improvement.** For the record, the `All files` row is now
    62.76% funcs and 62.36% lines. That is a different fact and must not be cited
    as justification for the threshold.
  - **Tightening it.** Raise `coverageThreshold` above `0.10` and the gate starts
    biting. The lowest file is `src/api/auth.ts` at 16.67% funcs, so anything
    above ≈`0.1667` is red today. Next are `src/utils/dates.ts` (20.00% funcs),
    `src/api/client.ts` (35.71% funcs) and `src/cache/index.ts` (37.50% funcs). The real work is tests for
    `src/api/auth.ts` and `src/api/client.ts`, the two lowest-covered files.

  **Discovery is scoped to `tests/` — do not remove `[test] root`.** `bunfig.toml`
  also sets `[test] root = "./tests"`. Without it, a bare `bun test` walks the
  entire working tree, and this repo's layout puts git worktrees *inside* the
  main checkout (`chore-spec-integrity-gate/`, `fix-sandbox-observed-behaviour/`,
  `t3-*/`). Each one was collected as another copy of the whole suite: observed
  2026-10-19 from the main checkout, **1586 tests across 47 files** with **four**
  `GATE2_E2E_RESULT` lines (75–76 tests) and **four** `GATE13_PAGINATION_RESULT`
  lines (`sites=65`, `65`, `68`, `65`) — different numbers because each checkout
  was at a different commit. Anyone reading "one" count was reading whichever copy
  sorted last. Bun does **not** honour `.gitignore` for test discovery (verified:
  gitignoring a nested copy still collected it), so `root` is the only fix that
  holds for every invocation, including a bare `bun test` typed by hand and
  `bun run test`. Explicit paths still resolve as before — `bun test ./tests` and
  the opt-in live tier `bun test ./tests/live/mindbody-live.e2e.ts` both work.
  `scripts/check-gates.sh` additionally passes `./tests` as belt-and-braces.

  **Coverage-collection caveat — `bun test` reports files it never ran.** This is
  separate from the threshold and matters precisely when the threshold is
  tightened. `bun test --coverage` emits a row for files that were **not
  executed**, not only for the ones a test actually exercised. Verified by running
  the live tier on its own (`SKIP_LIVE_E2E=1 bun test --coverage ./tests/live/mindbody-live.e2e.ts`):

  ```
   tests/live/live-config.ts       |   75.00 |   20.99 |
   tests/live/mindbody-live.e2e.ts |   25.45 |   15.29 |
  ```

  on a run that reported **0 pass, all skipped, 0 fail**. Those figures describe
  module-level top-level statements only; nothing in either file's bodies ran.

  Today this is harmless, because the default `bun test` never loads
  `tests/live/` at all — the file is absent from the table and the aggregate
  stays accurate. It becomes a trap the moment `coverageThreshold` is raised
  toward its real per-file semantics: **a file that was never executed can be the
  row that trips the gate.** So when you tighten the threshold, read the table for
  rows you did not expect, and treat an unexplained low row as *this file never
  ran*, not *this file needs tests*. The same trap applies to any future suite
  kept out of the default run.
- **Gate 2 — end-to-end / acceptance suite (applies).**
  [`tests/e2e-mcp-server.test.ts`](../tests/e2e-mcp-server.test.ts) is the
  acceptance gate. It is deliberately **not** the same thing as
  `tests/classManagement.test.ts`, which imports tool functions and injects a fake
  client — that proves the transform logic and says nothing about transport
  wiring, tool registration, JSON-RPC framing, or schema conformance.

  What the E2E suite actually does, top to bottom:

  1. Starts `tests/support/mindbody-stub.ts`, a `node:http` server on an ephemeral
     **loopback** port that serves `POST /public/v6/usertoken/issue` plus 28 endpoints with Mindbody-shaped payloads:
     `/client/clients`, `/client/addclient`, `/client/updateclient`,
     `/client/clientvisits`, `/client/clientaccountbalances`,
     `/client/activeclientmemberships`, `/client/clientschedule`, `/client/addarrival`,
     `/class/classes`, `/class/classdescriptions`, `/class/waitlistentries`,
     `/class/classschedules`, `/staff/staff`,
     `/sale/services`, `/sale/packages`, `/sale/products`, `/sale/contracts`,
     `/sale/checkoutshoppingcart`, `/sale/purchasecontract`,
     `/appointment/staffappointments`, `/appointment/bookableitems`,
     `/appointment/activesessiontimes`, `/appointment/addappointment`,
     `/appointment/updateappointment`, `/site/sessiontypes`, `/site/sites`,
     `/site/locations` and `/site/programs`. Any other path is a
     hard 404 with a Mindbody `Error` envelope, so an unexpected call fails loudly.
     Every GET list route pages through one shared `paginate()` helper: it honours
     `Limit`/`Offset` and answers with a spec-shaped `PaginationResponse`
     (`RequestedLimit`, `RequestedOffset`, `PageSize`, `TotalResults`). Two routes
     also cap rows per page below the asked `Limit` — `/class/classes` at 3 and
     `/staff/staff` at 1 — so multi-page walks are exercised end to end.
  2. Spawns the **real** `src/index.ts` with `@modelcontextprotocol/sdk`'s
     `StdioClientTransport` — a genuine subprocess, not an import.
  3. Drives it with the SDK `Client`: `initialize`, `tools/list`, `tools/call`,
     `ping`.

  `MINDBODY_API_URL` is honoured by **both** consumers, which the suite asserts
  rather than assumes: the OAuth token fetch in `src/api/auth.ts` and the axios
  client in `src/api/client.ts` each read it independently. The test proves the
  token endpoint was hit on the stub with the right `Api-Key`/`SiteId` headers and
  source-credential body, and that the token it issued is then attached to the
  API calls.

  What it covers, in the terms the gate is for:

  | Concern | Where |
  |---|---|
  | Handshake: protocol version negotiated, server name/version reported, `tools` capability declared, diagnostics on stderr not stdout | `handshake` |
  | Tool registration: the exact 40-name set from `index.ts`, unique, well-formed names, non-empty descriptions | `tools/list` |
  | Schema conformance: every `inputSchema` parses as JSON Schema, is `type: "object"`, every `required` entry exists in `properties`, every property has a `type` | `tools/list` |
  | Real dispatch across four domains: clients (`getClients`, `addClient`, `updateClient`, `getClientVisits`, `getClientAccountBalances`, `addClientArrival`), orders (`getPackages`, `getProducts`, `getContracts`, `checkoutShoppingCart`, `purchaseContract`), appointments (`getStaffAppointments`, `getBookableItems`, `getActiveSessionTimes`, `addAppointment`, `updateAppointment`, `cancelAppointments`), and the site and service-definition reads (`getSites`, `getServices`, `getSessionTypes`) | `domain — clients`, `domain — orders`, `domain — appointments`, `domain — site`, `domain — service definitions` |
  | Pagination end to end: `getClasses` reads all 7 classes over three capped pages (`Offset` 0, 3, 6, each `Limit=200`); `getTeacherSchedule` finds a teacher who is only on staff page two and reads both pages of her classes; `getClassDescriptions`, `getWaitlistEntries`, `getClassSchedules`, `getLocations`, `getPrograms`, `getClientMemberships` `getClientEnrollments` and `getClientSchedule` (via `/client/clientschedule`) each go through the pager; every GET in the session carried `Limit=200` and an `Offset` | `pagination — multi-page walks through the real server`, `process health` |
| OAuth user token: issue and attach, 60s expiry skew, 23-hour fallback when `Expires` is absent, fail closed on refusal or missing source credentials (no API-key-only requests), concurrent callers share one issue | `OAuth user token — …`, `tests/auth-fail-closed.test.ts` |
  | Error paths: unknown tool name → `isError` result, missing required argument → Mindbody error message + code, upstream 4xx → error result then recovery | `tools/call — error handling` |
  | Process health: still alive and answering after every call above, and every outbound request landed on the loopback stub | `process health` |
  | Startup rejection: exits 1 with `Missing required environment variable: …` for each of the four required vars | `startup rejection` |

  The schema checks are the **replacement for the deleted `validate-mcp` CI
  step**: they run against the schemas the server actually advertises over the
  wire, not against a copy in the repo.

  **Hermeticity.** No network, no real credentials, no dependence on the repo
  `.env`:
  - the child's environment is built from scratch in `buildStubEnv()`; only
    `PATH` is inherited, and the suite asserts the exact key set. `bunfig.toml`
    sets `dotenv = true`, so the *test* process holds the developer's real
    credentials in its own environment — none of them reach the child;
  - the child's `cwd` and `HOME` are an empty `mkdtemp` scratch directory, so
    neither `dotenv.config()` in `src/index.ts` nor bun's own loader can find a
    `.env` (asserted);
  - all Mindbody values the child can see are hard-coded fakes
    (`e2e-fake-api-key`, site `-99`, …);
  - `HTTP_PROXY`/`HTTPS_PROXY` point at a closed loopback port with
    `NO_PROXY=127.0.0.1`, an **egress trap**: loopback bypasses the proxy, so
    anything aimed off-box fails with `ECONNREFUSED` instead of quietly reaching
    `api.mindbodyonline.com`. Verified live — repointing `MINDBODY_API_URL` at the
    real host under this env yields
    `Network Error: connect ECONNREFUSED 127.0.0.1:1`. The suite passing with the
    trap armed is therefore positive evidence that it made no off-box request.

  **How the runner executes it.** Gate 2 is **subsumed by Gate 1**: the file is
  named `*.test.ts`, so the runner's single `bun test` already spawns it. Running
  it a second time would re-spawn the whole subprocess suite for no extra signal,
  so `scripts/check-gates.sh` derives Gate 2's verdict from Gate 1's log instead of
  re-running it. Because bun only prints a file header when a test in that file
  *fails*, the file name is absent from a green log — so the suite prints its own
  result line, `GATE2_E2E_RESULT tests=N failures=M`, from `afterAll`. Gate 2 is
  fail-closed on all three: sentinel missing (suite did not run, or `beforeAll`
  threw) → FAIL; `failures > 0` → FAIL; `tests == 0` → FAIL; otherwise PASS.
  Demonstrated: sabotaging the stub's payload shape gives
  `FAIL Gate 2 E2E acceptance suite (N of M failing)` (M is whatever the suite
  held at the time) and a non-zero runner exit;
  removing the file gives
  `FAIL Gate 2 E2E acceptance suite did not run …`.

  **What Gate 2 does NOT prove (residual gap).** It proves the MCP server's own
  behaviour against a stub it fully controls. Still uncovered:
  - **live-credential tool calls against the real Mindbody API.** Whether the
    real v6 endpoints return the shapes modelled in `tests/support/mindbody-stub.ts`
    and `docs/openapi.json` is not proven. The stub was written from the tools'
    reading of the API; if Mindbody renames a field, Gate 2 stays green and
    production breaks. `bun run test:tool` remains the manual check for that. An
    opt-in live tier targets exactly this gap (see the live-tier entry below). It
    has now been run against the sandbox, but its last recorded run is not all
    green (see [`tests/live/README.md`](../tests/live/README.md)), so the gap is not closed.
    A read-only, sandbox-only beta smoke now covers the configuration half of
    this gap: [`scripts/beta-smoke.sh`](../scripts/beta-smoke.sh) proves credential
    resolution, staff-token attachment in the server process, and representative
    read-only calls against `-99`; see [`docs/beta-smoke.md`](beta-smoke.md). It
    writes nothing, is not part of `bun run check`, and does not replace the
    write-committing live tier.
  - **SSE transport.** Everything here is STDIO. The SSE transport is covered
    outside Gate 2, still inside Gate 1's `bun test`: `tests/sse-routing.test.ts`
    runs the routing in-process and the real `src/index.ts` with
    `--transport sse` against this stub (`initialize`, `tools/list` compared
    with STDIO, one tool call, with and without `MCP_AUTH_TOKEN`), and
    `tests/sse-auth.test.ts` covers the bearer check. `bun run test:sse` remains
    a manual script for a server that is already listening.
  - **Streamable HTTP transport.** `tests/http-server.test.ts` covers the server
    in-process: the `/health` and `/mcp` routes, the Cloudflare Access JWT check
    (issuer, audience, expiry, RS256), the loopback-only rule for
    `MCP_ALLOW_UNAUTHENTICATED`, `MCP_ALLOWED_HOSTS`, and the SIGTERM drain. It
    does not spawn the real process or exercise a live Access application.
  - **Retry-on-5xx** is covered by `tests/api-client-retry.test.ts` (loopback
    servers, a 1 ms backoff injected through the client's constructor), not by the
    E2E suite: a GET is retried on a 5xx or a lost response (1 attempt + 3 retries)
    and a POST is never replayed, because Mindbody's v6 spec has no idempotency
    key. The E2E upstream-fault test still uses a 4xx to keep the hook fast.
  - **Refresh on 401** (`src/api/client.ts` response interceptor) is covered only
    for the replay-once step (`tests/api-client-retry.test.ts`, no source
    credentials); the token re-issue itself is covered by
    `tests/auth-fail-closed.test.ts`.
  - **Per-property `description` coverage** in `inputSchema` is not asserted:
    `updateClient.updates` and its 13 nested properties carry no `description`, so
    a universal check would fail on the current source. Tool-level descriptions
    are asserted; per-property `type` is asserted for all. Adding the missing
    descriptions is a `src/index.ts` change, i.e. Gate 11 work, not gate work.
- **Live E2E tier against a real Mindbody sandbox (gap — opt-in, not in the runner).**
  A second, opt-in acceptance tier now exists at
  [`tests/live/mindbody-live.e2e.ts`](../tests/live/mindbody-live.e2e.ts),
  documented in [`tests/live/README.md`](../tests/live/README.md). It is
  not a passing gate and not wired into the runner. It has now been run against
  the sandbox; its last recorded result is in the Status section of that README.
  With `SKIP_LIVE_E2E=1` it reports `0 pass, all skipped, 0 fail` (exit 0), which
  proves only the skip path, not the live calls.

  **What it is.** The same mechanics as Gate 2 — `src/index.ts` spawned as a real
  subprocess over STDIO, real MCP JSON-RPC (`initialize`, `tools/list`,
  `tools/call`), `beforeAll`/`afterAll` owning the lifecycle with teardown in
  `finally` — with exactly one substitution. The local stub
  `tests/support/mindbody-stub.ts` becomes the **real** Mindbody environment at
  SiteId `-99` (the sandbox). It therefore also proves the credentials, the SiteId
  and the sandbox IP allow-list are wired correctly, which Gate 2 structurally
  cannot.

  **How it is run — by filename, deliberately.**
  ```bash
  bun test ./tests/live/mindbody-live.e2e.ts
  ```
  It is **not** part of `bun test`, and that is the design, not an oversight. The
  file is named `mindbody-live.e2e.ts`, and `.e2e.ts` matches none of Bun's
  collection patterns (`*.test.ts`, `*_test.ts`, `*.spec.ts`, `*_spec.ts`), so a
  bare `bun test` ignores `tests/live/` entirely and the default suite stays
  hermetic and fast.

  **Why it is not wired into `scripts/check-gates.sh`.** Two independent reasons,
  and the second is the one that decides it:
  1. The tier is *designed to be absent* from `bun test`. Gate 2 works because it
     derives its verdict from a sentinel line (`GATE2_E2E_RESULT`) printed by a
     suite `bun test` really did run. A file the run never collects cannot print a
     sentinel, so Gate 2's mechanism cannot be extended to it. The runner would
     have to invoke the tier directly instead — which would put live sandbox
     credentials, real record writes and a rate-limited third party behind every
     `bun run check`, every pre-commit hook and every CI job.
  2. The tier **skips** rather than passes when credentials are absent, so a gate
     wiring it in would have to treat "skipped" as its own reported outcome,
     visibly distinct from "passed" and never rolled up into a pass. How a
     credential-gated, non-blocking, never-green tier should appear in a pass/fail
     summary is a **policy decision, not a mechanical one**, so it is recorded
     here rather than silently baked into the runner.

  **Status: run against the authenticated `-99` sandbox (2026-10-17).** Token
  issue, the site-zone lookup and the default appointment lifecycle (including the comp-paid checkout)
  (client, booking, reschedule, arrival, guard checks, cancellation) run for real.
  The last recorded result, including what is still failing, is in the Status
  section of [`tests/live/README.md`](../tests/live/README.md); read that rather
  than a copy here. Read every `LIVE …` block a run prints, not only the
  pass/fail tally.

  **Credentials — names only, never values.** The tier reads a separate
  `MINDBODY_TEST_*` namespace and never `MINDBODY_*`. That separation is a
  human-facing guard: an operator's production credentials may already be in
  `process.env` (exported by a shell, or loaded from a consumer `.env` by
  `bunfig.toml`'s `dotenv = true`), and inheriting them would create clients and
  appointments inside somebody's live account on first use. The mechanical guard
  does not depend on the absence of a file: `buildLiveChildEnv`
  ([`tests/live/live-config.ts`](../tests/live/live-config.ts)) constructs the
  spawned server's environment from the resolved `MINDBODY_TEST_*` values instead
  of spreading `process.env`, and the child's cwd is an empty scratch directory.
  In this repository there is normally no `.env` at all: the dev and start
  scripts resolve credentials from 1Password through `op run`.

  | Variable | Required | Meaning |
  |---|---|---|
  | `MINDBODY_TEST_API_KEY` | yes | Sandbox API key |
  | `MINDBODY_TEST_SOURCE_NAME` | yes | Source name for the user-token flow |
  | `MINDBODY_TEST_SOURCE_PASSWORD` | yes | Source password |
  | `MINDBODY_TEST_SITE_ID` | no | Defaults to `-99`. **Any other value is refused**, not skipped |

  Values come from the shell environment or from the sandbox 1Password item
  through `scripts/live-e2e.sh`. There is no saved credentials file, and a `.env`
  is not a credential path: never put them in a repo `.env` or in this document.
  In this repository there is normally no `.env`: the dev and start scripts
  resolve credentials from 1Password through `op run`.

  **Financial writes always commit, and the server forces that.** Both Mindbody
  endpoints accept `Test: true`, which validates without committing, and the MCP
  server exposes neither (see the product limitations below). So through this
  server every checkout really commits: `checkoutShoppingCart` creates a Sale with
  tax lines and a payment transaction, and `purchaseContract` creates a
  ClientContract with an AutoPay schedule. The `-99` sandbox is shared and its data
  is not private. Every default run leaves records that cannot be removed: a
  comp-paid sale and an account-credit ClientContract, neither reversible through
  this server, and a client that v6 has no delete endpoint for. Both financial
  writes move no money of the operator's and touch no payment instrument — see
  tests/live/README.md.

  **Skip vs fail.** Exactly two automatic skips, both statements about the machine
  rather than the code: `SKIP_LIVE_E2E` is set, or no `MINDBODY_TEST_*`
  credentials are configured. Everything else fails — a non-sandbox SiteId, HTTP
  403, HTTP 404, HTTP 5xx and any unexpected payload. There is deliberately no
  "the network is down, never mind" escape hatch, because a gate that goes quietly
  green while testing nothing is worse than no gate. A banner prints the decision
  before any test runs, so "skipped" and "passed" are never indistinguishable.
- **Product limitations exposed by the live tier (independent of testing).**
  Both are gaps in the MCP server's tool surface against Mindbody v6, not test
  problems. They surfaced while writing the live tier and are recorded here so they
  are not rediscovered later as bugs:
  - **Appointment cancellation (resolved, with one limit).** `updateAppointment`
    refuses `execute: cancel` and `latecancel` client-side, with no API call.
    Cancellation goes through `cancelAppointments`, which verifies ownership, start
    time and status before it writes. The remaining limit: an appointment that has
    been checked out is `Completed`, the guard refuses it, and no MCP path reverses
    a sale (`returnsale` is not exposed). The live tier cancels its appointment
    through `cancelAppointments` during cleanup, and re-notes it as a LEFTOVER only
    when it was checked out first.
  - **Financial writes always commit.** Neither `checkoutShoppingCart` nor
    `purchaseContract` exposes v6's `Test: true` flag, so both always create real
    records, with no dry-run mode. `returnsale` can reverse a sale but is not
    exposed either, and a return is a second record, not a deletion. Nothing in
    v6 deletes a ClientContract, so `purchaseContract`'s leftover stands until it
    is removed by hand.
- **Gate 3a — linter (applies); no formatter (gap).** `bun run lint` runs
  oxlint with its default rules over `src`, `tests` and `scripts`, with
  `--deny-warnings`, so any finding fails. It replaced `tsc --noEmit --strict`,
  which was Gate 6 run again rather than a linter. There is no config file: add
  `.oxlintrc.json` only to turn rules on. No formatter is wired.
- **Gate 3b — no complexity budget (gap).** The budget is strict McCabe
  complexity ≤ 10 per function, tests excluded, no grandfathering. oxlint has
  the rule (`eslint/complexity`), but turning it on at 10 over `src` reports 33
  functions today, so it is not enabled. To close it: bring those functions under
  10, then add `"eslint/complexity": ["error", 10]` to an `.oxlintrc.json`
  override scoped to `src/`. Do not raise the threshold or grandfather existing
  functions.
- **Gate 8 — security and secret scan (applies; secret scan passes).**
  - **Audit.** `npm audit --audit-level=moderate` → **`found 0 vulnerabilities`**,
    exit 0. The 12 advisories that made this gate red were **lockfile staleness,
    not bad dependency declarations**: `package.json` was never edited — it already
    declared `@modelcontextprotocol/sdk ^1.17.2` and `axios ^1.7.7`, both of which
    permit the patched releases. Regenerating both lockfiles *after* purging the
    hidden `node_modules/.package-lock.json` was what fixed it, which is why simply
    deleting the lockfiles was not enough. Resolution moved
    `@modelcontextprotocol/sdk` 1.17.2 → 1.32.1 and `axios` 1.10.0 → 1.20.0; no
    direct dependency crossed a major version.
  - **Compatibility check after any bump.** A version bump is not done until these
    are also green: `bun run typecheck`, `bun run lint`, `bun test` (0 fail).
  - **Secret scan.** The single source of truth is the committed script
    [`scripts/secret-scan.sh`](../scripts/secret-scan.sh). Both workflows call
    it; neither embeds the pattern:
    ```bash
    bash scripts/secret-scan.sh          # scans "."
    bash scripts/secret-scan.sh <path>   # scans <path>
    ```
    **Run the script — do not copy its contents out of it.** A hand-written
    local variant, or an inline copy in a workflow, is exactly how copies drift
    apart; the pattern and the exclusion list now change in one place.

    **Scope: the current checkout.** The scan covers the checkout it is run in,
    not every directory beneath it. A linked git worktree nested inside the target
    is a separate checkout on its own branch, so it is excluded. The script lists
    `git worktree list --porcelain`, keeps the paths nested under the target, and
    skips only those whose `.git` is a **file** (a linked worktree; a clone has a
    `.git` directory and is not skipped). Each excluded worktree scans itself when
    the script runs from its own root. Every exclusion is **printed** before the
    result, so a pass is auditable: the log names what was not scanned. If the
    worktree list cannot be read, nothing is excluded. This exists because one
    branch's in-flight edit to `ci.yml` or `deploy/k8s-deployment.yaml` must not
    turn another branch's gate red on a file that is not its own.

    **Residual gap, stated plainly.** `grep --exclude-dir` matches on the
    **basename** anywhere under the target. A directory elsewhere in the checkout
    that shares a worktree's name is therefore skipped as well. The script finds
    such directories and emits a `::warning::` naming them, so the gap is reported
    rather than silent, but it is not closed: files inside one of them are not
    scanned. This check is not gap-free.

    What it does, so the guarantees can be checked by reading it rather than
    trusted: it runs under `set -uo pipefail` (deliberately **no** `set -e`,
    because the `grep` exit code is the control signal and is captured with
    `||`), takes an optional path argument defaulting to `.`, and scans it with
    `grep -rlE` — **filenames only**, so a matched secret value can never reach
    a terminal or a CI log — under an exclusion list that skips `.git`,
    `node_modules`, `dist`, `coverage`, `*.md`, `.env` / `.env.*`,
    `*.local` / `*.local.*`, `*.example` / `*.example.*`, both lockfiles, and the
    nested linked worktrees described under Scope above. The
    `.env` exclusions are load-bearing in the other direction: real credentials
    are never scanned in the first place. A `case "$rc"` block then resolves the
    grep exit and **fails closed**: `1` → `[PASS] No hardcoded secrets found`,
    `0` → `[FAIL]` with the sorted filenames and "Remove it and ROTATE the
    credential.", anything else → `[FAIL] Secret scan could not complete`,
    because a *broken* scan must not pass silently. It prints `[PASS]`/`[FAIL]`
    and exits non-zero on failure.
  - **Current result: passes.** `bash scripts/secret-scan.sh` run from the repo root
    exits 0 with `[PASS] No hardcoded secrets found`, after printing the one nested
    worktree it excludes, `fix-sandbox-observed-behaviour/` (checked 2026-10-18).
    The exclusion is listed in the output, not inferred from this line; re-run the
    script rather than trusting the date. The script **is** run by
    `bun run check` (`scripts/check-gates.sh`), as Gate 8 and the first thing the
    runner does, and therefore on every commit — see the Gate 8 runner section
    below. CI (`ci.yml`, `security` job) and all five jobs in
    `release.yml` do call it.

  - **In the runner: two parts, both offline and fail-closed.**
    `scripts/check-gates.sh` runs Gate 8 first, before any build, so a credential
    is refused in the first seconds of a commit instead of after a full suite:

    ```bash
    bash scripts/secret-scan.sh .        # part 1 — the CI script, verbatim
    git diff --cached --name-only        # part 2 — names only, never contents
    ```

    Part 2 exists because of a gap part 1 has **by design**: the scan excludes
    `.env` and `.env.*`, since a scanner must never read a real credential file to
    prove it cannot contain one. That makes `.gitignore` the only thing keeping
    `.env.production` out of a commit, and `git add -f` defeats `.gitignore`
    silently. Part 2 refuses any staged path matching `.env` / `.env.*`, with
    `.env.example` (the one tracked `.env*` file) allowed. It reads the index
    only, prints names only, and passes on an empty list — with nothing staged,
    a bare `bun run check` has nothing to check.

    Wiring the scan in is also what surfaced its strictness: the first version of
    this gate named its own log file `SECRET_LOG="$LOG_DIR/secret-scan.log"`, and
    the scan correctly flagged the runner, because `SECRET_LOG=` plus a quoted
    8+ character value is credential-shaped. It is now `SCAN_LOG`. CI never saw
    that, because CI calls the scan directly and not the runner.
  - **Not in the runner: `npm audit`.** `npm audit --audit-level=moderate` needs
    the npm registry, so a pre-commit hook that ran it would depend on the
    network and would fail closed on someone being offline — blocking every
    commit for a check that CI already performs and that is green. The scan is
    wired; the audit is not, by choice.
  - **Coverage.** The scan runs in `.github/workflows/ci.yml` (`security` job,
    "Check for secrets") **and** in all five jobs of `.github/workflows/release.yml`
    (`preflight`, `publish-npm`, `publish-github`, `publish-bun`, `create-docker`) —
    before anything is published, since a secret reaching a release commit reaches
    npm, a public registry and its mirrors within minutes. `ci.yml` now declares `permissions: { contents: read }`; it previously
    had no `permissions:` block at all, so `bun install` inherited the repository
    default token, often `contents: write`.
  - **Secrets stay out of the manifest by design.** `deploy/k8s-deployment.yaml`
    has no `kind: Secret`; `docs/SSE_DEPLOYMENT.md` shows the only supported
    path, an `op inject` heredoc of `op://` references piped to `kubectl apply`.
    No allowlist is needed for Kubernetes values, and re-applying the manifest
    cannot overwrite the live Secret.
  - `.env` is untracked and gitignored; never read or print it, and refer to
    variable names and lengths only.
- **Gate 13 — mandatory pagination (applies; passes; no allowlist).**
  **The rule.** Every Mindbody GET endpoint that accepts both `request.limit` and
  `request.offset` in [`docs/openapi.json`](openapi.json) (or
  `getCoursesRequest.limit`/`offset`, the one endpoint that names them
  differently) **must** be called through `fetchAllPages`: in
  [`src/api/client.ts`](../src/api/client.ts). A paginated
  endpoint called with a single GET is a failure, because it silently returns
  page one as if it were the whole list. **There is no allowlist and no
  per-endpoint exemption.** The fix for a violation is to page the call, never
  to exempt it.

  **The command.**
  ```bash
  bun test tests/pagination-gate.test.ts
  ```
  It is static and deterministic: no network, no subprocess, no credentials. It
  loads `docs/openapi.json`, classifies every GET path (prefix
  `/public/v{version}` stripped, lowercased) as paginated or not, then parses every
  `.ts` and `.tsx` file under `src/` and `scripts/` (the roots
  are listed in `SCAN_ROOTS`; `node_modules` is outside them) with
  the TypeScript compiler, one program per root under that root's own tsconfig
  (so `@/` imports resolve). Comments
  are not code, so a commented-out call is not counted. Rule 4 also asserts that
  every root has files to parse, so a root silently dropped from the scan cannot
  pass.

  **How a call is recognised: by the type of its receiver, not its name.** The
  scanner does not look for the identifiers `client` / `mindbodyClient`. It looks
  at every `.get(…)` and `.request(…)` call, whatever the receiver is called and
  however it is written: `api.get(p)`, `mb.get(p)` after
  `import { mindbodyClient as mb }`, `this.mindbody.get(p)`, `client?.get(p)`,
  `client['get'](p)`, `(client.get as any)(p)`, or a receiver on the line below.
  A call is ignored only when the receiver's **type** is on the benign list
  (`BENIGN_RECEIVER_TYPES` in [`tests/support/api-call-scanner.ts`](../tests/support/api-call-scanner.ts): `Map`, `ReadonlyMap`, `WeakMap`,
  `URLSearchParams`, `Headers`, and this repo's `SimpleCache` / `SimpleTtlCache` /
  `TtlCache`), because those `.get` calls are keyed lookups, never an HTTP read.
  Anything else, including an `any`-typed receiver or axios itself, is treated as
  a possible Mindbody client. That is fail-closed: a new cache type must be added
  to the list to be ignored, a visible one-line change. The path argument is
  resolved by type too, so a hoisted `const CLASSES_PATH = '/class/classes'`
  counts as the literal it is. The known false positive, a path-keyed
  `routeTable.get('/class/classes')` on a `Map`, is excluded deliberately by that
  type rule; the same call on a renamed Mindbody client is a call site.

  **What counts as a violation** — one `test` per rule; each failure lists every
  offender as `file:line → path`:
  1. a `.get('/…')` / `.get<T>('/…')` call (single line or multi-line, any
     non-benign receiver) whose path the spec paginates;
  2. any GET path — through `.get` or `fetchAllPages` — that is not a GET in the
     spec (an unknown endpoint cannot be classified, so it fails);
  3. a `fetchAllPages` call on a path the spec does **not** paginate;
  4. a scan root holding fewer call sites than its own floor (`minSites` in
     `SCAN_ROOTS`), checked per root and independently of the total, or a floor
     that has gone stale. Floors as of 2026-10-19: `src/` **40** = 38
     `fetchAllPages` calls plus single GETs to the two non-paginated endpoints
     `/class/classvisits` and `/site/activationcode`;
     `scripts/` **0** (it holds no Mindbody read, and must still be scanned);
     total 40, which is the `sites=` the runner prints. Each floor equals the found
     count today, so deleting a call site, or turning one into a read the scanner
     cannot see, fails. The suite prints
     `GATE13_PAGINATION_ROOTS src/=40/40 scripts/=0/0 (found/floor)`
     (informational, not parsed by the runner): recount from that line, never
     from this document. A root more than 5 sites (`ROOT_FLOOR_SLACK`) above its
     floor also fails with "raise minSites", so the floor cannot quietly fall
     behind again (it once sat well behind the real count). Lower a
     floor only when call sites are really removed;
  5. a call site the scanner cannot resolve to a literal path: `fetchAllPages`
     with a non-literal path (aliased imports and `paging.fetchAllPages(…)` are
     followed), a `.get(…)` on a non-benign receiver whose path is not a literal
     `'/…'`, any `.request(…)` on a non-benign receiver, and `.get` / `.request`
     / `fetchAllPages` taken as a value (`const read = client.get`,
     `client.get.bind(client)`, `const page = fetchAllPages`), where the call site
     no longer shows the path. Two exemptions, both found structurally (by
     parsing the file), never by line number: the request `fetchAllPages` itself
     issues (inside that function's body), and everything inside the body of
     `class MindbodyApiClient` — the axios wrapper both code bases define under
     that name, whose `get(endpoint)` hands a caller-supplied path to
     `this.client`. Those are the transport; the wrapper's own callers are what
     the scan checks. The global `fetch(url)` (what a script would use) is read
     the same way: a Mindbody URL or `/…` path is a call site, the public spec
     document `/swagger/doc` (what `scripts/update-spec.ts` fetches) is not a site
     read, and a URL that is not a literal fails here;
  6. a network client on a live line of code the scanner cannot parse. The
     TypeScript scan cannot read shell, so **shell and PowerShell scripts are not parsed**:
     every `*.sh` and `*.ps1` under `scripts/` must contain no
     `curl`, `wget`, `ncat`, `socat`, `telnet`, `fetch`, `axios`,
     `XMLHttpRequest`, PowerShell web or socket client (`Invoke-WebRequest`,
     `Invoke-RestMethod`, `iwr`, `irm`, `Start-BitsTransfer`, `Test-NetConnection`,
     `Net.*` classes), `/dev/tcp/`, absolute `http(s)://` URL or `mindbodyonline`
     on a non-comment line (only `#` starts a comment). The one exception is the
     sidecars' loopback health poll and URL assignments, matched as whole lines
     (`LOOPBACK_LINES` in the test): `127.0.0.1` only, with nothing added to the
     line. A script that uses a variable port there must keep it numeric. The list
     is checked to be non-empty (the runner, the live-tier launcher and the
     PowerShell sidecar must be in it), so a moved directory cannot make it
     vacuous. A script that needs any other network call must be rewritten as a
     `.ts` file under `scripts/`, where it is scanned.

  A scanner self-test runs the same scanner over
  [`tests/fixtures/gate13/`](../tests/fixtures/gate13/README.md), which sits
  outside every scan root so the real gate never sees it. There is one `escape-*`
  fixture per way a read once got past the scanner (renamed receiver parameter
  with a hoisted path, the same with a dynamic path, an aliased import,
  `this.mindbody`, a computed member, a cast call, a method taken as a value,
  `fetchAllPages` taken as a value, a script's global `fetch` with a hoisted or a
  dynamic URL), and the test asserts the gate goes red on each; a temporary file
  exercises the rule 6 detector.
  `still-caught.ts` pins the forms that were always caught (axios, `client?.get`,
  a receiver on the previous line, `fetchAllPages as pageAll`, a dynamic path),
  and the `ok-*` fixtures pin what must stay green: multi-line and generic calls,
  comments, the `Map` route table, and the exempt transport. A `.tsx` test covers
  file discovery. A scanner regression fails the suite directly rather than only
  lowering the count.

  **How `fetchAllPages` pages.** It sends `Limit` = page size (default 200, set
  per call) and advances `Offset` by the number of rows actually received. An
  empty page ends the walk unless an earlier page with rows reported a larger
  `TotalResults`, or, when none did, the empty page itself reports one (then it
  throws). The empty page's own total never replaces an earlier one, so its `0`
  cannot hide a short walk. When the server reports `TotalResults`, the walk
  continues until that many rows are collected, so a server that serves fewer
  rows than asked (a silent cap) is still read to the end. Without
  `TotalResults`, it stops on the first page shorter than the smaller of
  `RequestedLimit` and the first page's length. (`PageSize` is the row count of
  that response per the spec, so it is not a cap.) It throws, never truncates:
  after `MAX_PAGES` = 100 pages (exported) with the path and the row count,
  on an empty page before `TotalResults` rows were collected, when more rows
  arrive than `TotalResults` claims (e.g. `TotalResults: 0` beside a non-empty
  page: the reported total is checked against the rows, not trusted alone), and
  when a page of two or more rows consists only of rows already received
  (a verbatim, reordered or wrapped-around replay: the server is ignoring
  `Offset`). A page that merely shares some rows with earlier ones is accepted,
  because duplicate source rows, a concurrent insert and overlapping list keys
  all produce that; a one-row page is judged against the previous page alone.
  Covered by `tests/fetchAllPages.test.ts`.
  The live API does honour a `Limit` above 200: `Limit=500` returned
  `RequestedLimit 500, PageSize 141, TotalResults 141`.

  **How the runner executes it.** Like Gate 2, Gate 13 is subsumed by Gate 1: the
  file is a `*.test.ts`, so the runner's single `bun test` already runs it. The
  suite prints `GATE13_PAGINATION_RESULT sites=N violations=M` from `afterAll`,
  only once the scan has completed, and `scripts/check-gates.sh` derives the
  verdict from that line. It is fail-closed: sentinel missing (file renamed,
  deleted or excluded, or the scan crashed) → FAIL; `sites=0` → FAIL;
  `violations>0` → FAIL; otherwise PASS. Demonstrated 2026-10-17: reverting the
  `/class/waitlistentries` call in `src/tools/classManagement.ts` to a single
  `client.get` gave
  `src/tools/classManagement.ts:233 → /class/waitlistentries (get)` under rule 1
  and `FAIL Gate 13 mandatory pagination (1 violation(s) across 30 call sites; …)`,
  with a non-zero runner exit. Moving the gate file away gave
  `FAIL Gate 13 mandatory pagination did not run (no GATE13_PAGINATION_RESULT …)`.

  **Runtime counterpart.** The E2E suite's `process health` block asserts that
  every GET the server sent during the session carried `Limit=200` and an
  `Offset`. That holds because every GET route the stub serves is paginated in
  the spec, so a single-GET regression on a stubbed route also fails Gate 2.

  **Scope limits (residual gap).** The scan covers `src/` and
  `scripts/*.ts`; any further code base must be added to `SCAN_ROOTS`. `tests/` is
  deliberately outside: its reads go to stubs and fakes, never a live site, and
  the opt-in live tier under `tests/live/` is run by hand against the sandbox.
  Shell and PowerShell scripts are only held to rule 6's deny-list, not parsed, so a script that
  reaches the network through an interpreter one-liner or a tool that list does not
  name (`python -c`, `nc`) would not be seen. Receiver detection is by
  type, so it is only as good as the types: a receiver the compiler types as `any`
  is flagged rather than trusted, but a Mindbody client deliberately laundered
  through a type on the benign list (`as Map<…>`) would not be seen, and neither
  would a method pulled apart by destructuring (`const { get } = client`) or
  reached through a computed, non-literal key (`client[name](path)`). The scan
  checks paths, not query parameters, so a call that sends a parameter the spec
  does not document (for example `Days` on `/appointment/activesessiontimes`)
  passes Gate 13. That is Gate 11 work.

  **Where the scanner lives.** The call-site scanner is
  [`tests/support/api-call-scanner.ts`](../tests/support/api-call-scanner.ts),
  shared with `bun run spec:coverage` (below); the rules, floors and fixtures
  above stay in the gate file. It sits under `tests/`, outside the scan roots,
  because its own reads of the spec (`item.get`) would otherwise be flagged.
- **Spec coverage report — `bun run spec:coverage` (not a gate; informational).**
  Reports which [`docs/openapi.json`](openapi.json) paths the registered MCP
  tools call and which they do not. Offline: it parses `src/` and reads the spec,
  no network, no credentials, ~2s. It is **not** run by `bun run check` and gates
  nothing by default; it is evidence for Gate 11 reviews and for picking the next
  endpoint to wrap.
  ```bash
  bun run spec:coverage              # informational, exits 0
  bun run spec:coverage -- --min 30  # exits 1 below 30% of spec paths covered
  SPEC_COVERAGE_MIN=30 bun run spec:coverage
  ```
  A threshold that is not a number from 0 to 100 exits 2. Output: each tool with
  the spec paths it reaches, the uncovered paths grouped by API tag (with their
  methods), paths called in `src/` that no tool reaches, call sites whose path or
  method the spec does not define, and a `Summary: covered/total` line.

  **How it maps tools to paths.** Call sites come from Gate 13's scanner, so path
  resolution is the same (hoisted constants, aliased imports, `fetchAllPages`),
  plus `.post('/…')` writes, which Gate 13 does not read. A tool is an object
  literal in `src/index.ts` with both `name` and `inputSchema` (the ListTools
  list), dispatched by its `case '<name>':` clause (an empty clause falls through
  to the next). From that clause, every identifier that resolves, through imports,
  to a function, method or function-valued const is followed transitively, and a
  call site belongs to the innermost named function that holds it. Nothing is
  hardcoded: a new tool or endpoint shows up on the next run. A path counts as
  covered when a tool reaches it with a method the spec defines for it; templated
  paths (`/pickaspot/v1/class/{classId}`) match any one segment.

  **Limits.** The graph counts a referenced function as reached, so a path a tool
  calls only on one branch is still covered; it over-approximates, never misses a
  path reached through a named function. Calls the scanner cannot resolve to a
  literal path are not mapped: the token issue in `src/api/auth.ts` builds its URL
  at runtime, so `/usertoken/issue` is reported uncovered although every request
  depends on it. The logic is in
  [`tests/support/spec-coverage.ts`](../tests/support/spec-coverage.ts), tested
  by `tests/spec-coverage.test.ts` against
  [`tests/fixtures/spec-coverage/`](../tests/fixtures/spec-coverage/); the CLI
  is `scripts/spec-coverage.ts`.
- **Gate 16 — OpenAPI spec integrity (applies; passes; offline).**
  `sha256(docs/openapi.json)` must equal the single value in
  [`docs/openapi.lock`](openapi.lock). Purely local: it reads two files and
  compares, with no network, no credentials and no Mindbody API call, and costs
  about a second. Fail-closed on all four ways this can go wrong — spec missing,
  lock missing, either digest not 64 lowercase hex digits, or a mismatch — and it
  **fails, never skips**. The mismatch message names both digests and points at
  `bun run spec:update`.

  The two "unparseable digest" checks are the load-bearing ones. Without them an
  **empty or truncated lock file compares equal to an empty digest and passes**,
  so deleting the lock — the one failure mode that most needs to be loud — would
  have read as green. Validating the shape before comparing removes that whole
  class of false pass.

  **Why it runs second, after Gate 8 and before Gate 1.** Gate 8 stays first: a
  committed credential is the highest-harm thing this runner can catch and cannot
  be un-published by waiting. Gate 16 is next, and before the ~13.7s test run,
  because two later gates *read this file*: `tests/classManagement.test.ts`
  validates tool calls against it at runtime (Gate 1), and Gate 13's scanner
  classifies its GET paths to decide what must be paged. If the spec had
  drifted, both would be checking the wrong document and would report green on
  evidence that does not exist — so a spec-integrity failure is cheaper to
  discover before the test suite than after it, and the gates downstream of it
  are only as trustworthy as this one. It is cheap and offline for the same
  reason Gate 8's scan is.

  **What it does not prove.** Only that the two committed files agree with each
  other. It does **not** check the spec against upstream — that would put a
  network call in a pre-commit hook, and would make every commit depend on a
  third party's uptime and on Mindbody's own schedule. Agreement with upstream is
  a separate, deliberate question, handled by the drift policy below.

  **Drift policy — the spec is pinned, not auto-followed.**
  `docs/openapi.json` is a live mirror of a document Mindbody controls, so it
  will change and the SHA-256 will move. That is expected and is not in itself a
  problem. The policy:

  - The spec is **pinned**. Gate 16 verifies the pin; nothing follows upstream
    automatically, and no CI job updates the file.
  - When `bun run spec:update` changes the SHA, that is a trigger to **re-run the
    reconciliation audit**, not a routine sync. The 46 call sites in
    [`docs/mindbody-spec-discrepancies.md`](mindbody-spec-discrepancies.md) were
    reasoned against one specific document, and **those verdicts do not transfer
    automatically to a different one**. A moved SHA invalidates the audit until
    it is re-run.
  - The SHA-256 every verdict in that audit depends on is recorded at the top of
    the audit document, so a future reader can tell in one glance whether the
    audit still applies to the file in front of them.
  - Refreshing a spec whose SHA an audit depends on must **never happen
    silently**. `scripts/update-spec.ts` prints both digests and the added and
    removed paths on any move, which is the raw material for the re-run decision
    and is sufficient for that purpose; what it lacked was any statement that an
    audit is at stake, so it now prints a banner naming the audit and this
    policy alongside the diff. It still writes both files and still exits 0 — it
    is a maintenance command, not a gate, and only Gate 16 blocks a commit.

- **Gate 12 — agent skill structure (RETIRED 2026-11-22: no longer anything to
  validate).** The vendored skills this gate examined lived in
  `.agents/skills/`; that directory is gone from the repo. Skills are now a
  machine-level install at `E:\.agents\skills`, registered for OpenCode through
  the `skills` array in `~/.config/opencode/opencode.jsonc`, so every project
  on the machine inherits them and no repo needs to vendor its own copy.
  Refresh them from `E:\` with
  `npx --yes skills@latest update -p`, or re-run
  `npx --yes skills@latest add mattpocock/skills -s '*' -a opencode -y` there to
  pick up new skills. With nothing vendored under the repo, `skills-ref
  validate` has no input; if skills are ever re-vendored into a repo, the
  findings below still apply and are kept for that case.

  **Retained analysis (in case skills are ever re-vendored).** `npx --yes
  skills-ref validate <dir>` passed for most directories and failed for
  `handoff`, `setup-matt-pocock-skills`, `teach`, `ubiquitous-language` and
  `zoom-out` — all on disallowed frontmatter keys `argument-hint` and
  `disable-model-invocation`. **This was a schema mismatch, not malformed
  skills:** `skills-ref` implements the open Agent Skills spec, which permits
  exactly six fields (`name`, `description`, `license`, `allowed-tools`,
  `metadata`, `compatibility`), while Claude Code's schema is a strict superset
  and both extension keys are documented, current Claude Code fields. **Do not
  edit the skills to satisfy the validator** — the keys are load-bearing
  (`disable-model-invocation: true` stopped skills that write files into the
  repo from auto-triggering; `argument-hint` on `handoff` is referenced by the
  skill's own body text). **And do not relocate the keys into `metadata:`** —
  Claude Code reads `disable-model-invocation` only as a top-level field, so the
  move turns the validator green while silently destroying the guard, with
  nothing failing anywhere. The correct automated check for vendored skills
  validates against the **Claude Code** schema rather than `skills-ref`, and a
  full `npx --yes` sweep needs network access, which is why this gate was never
  in the pre-commit runner.
- **Not in the runner, and why.** Gates 4, 5, 9, 10 and 11 need human judgement
  and are enforced by the done-done block in `AGENTS.md`, `Claude.md`, and
  `.github/copilot-instructions.md` pointing at this file. Gate 3b and Gate 12 are
  excluded for different reasons: Gate 3's complexity budget (3b) is not wired;
  Gate 12 is retired outright — the skills it validated are no longer vendored
  in this repo (see its entry). Gate 8
  is **half** in: its secret scan and staged-`.env` guard run as the first gate of
  the runner, so every commit is covered; only `npm audit` is left out, because it
  needs the registry and CI runs it. The runner covers Gates 1, 2, 3 (lint only), 6, 7, 8, 13
  and 16. Gates 2
  and 13 are executed by Gate 1's single `bun test` run and their verdicts read
  out of that run's log; see the Gate 2 and Gate 13 entries for why neither is
  invoked a second time. Gate 16 runs second, before Gate 1, because Gates 1 and
  13 both read the spec it verifies. The opt-in live
  E2E tier is likewise not in the runner; see its own entry above for why it is
  credential-gated and cannot run unattended.
- **Follow-up, tracked — closed.** Wiring the Gate 8 secret scan into the local
  runner and the pre-commit hook is **done** (2026-10-18): the scan runs as Gate 8
  in `scripts/check-gates.sh`, the hook execs that same script, and `bun install`
  installs the hook through the `prepare` script. The duplication blocker named
  here earlier stays resolved: the scan still lives in one committed script,
  `scripts/secret-scan.sh`, called by the runner and by both workflows, so the
  pattern and the exclusion list change in exactly one place. Nothing further is
  outstanding on this item. What is still **not** covered, deliberately: `npm
  audit` (needs the registry; CI runs it) and the basename-collision residual gap
  named under Gate 8, which the script reports as a warning but does not close.

## When a gate fails

Fix the code, not the gate. Diagnose the failure, fix all failures in the same
session where practical, and re-run until every gate is green. Never weaken a
check to force a pass.