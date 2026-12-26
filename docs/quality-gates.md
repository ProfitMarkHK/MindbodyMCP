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
and a post-install step for a repo that keeps its install footprint to what its
own gates and dev-only scripts need — Bun, TypeScript, oxlint, and one browser
driver for the dev-only sign-in recovery — with no post-install step, and
`core.hooksPath` is a single local `git config` line
that needs no network access. Enforcement is local by design; the GitHub Actions
workflow in `.github/workflows/ci.yml` is not the enforcement mechanism for
these gates and is out of scope for this checklist.

The hook execs `scripts/check-gates.sh`, so the runner is the only place a gate
is wired and nothing is duplicated between hook and runner. It runs the whole
suite on every commit, and Gate 1 dominates the time. The runner calls
`bun run test`, which runs 8 test files at a time (`--parallel=8`): measured on a
16-thread Windows PC on 2026-12-25, the suite took 14-18s that way and 66-70s one
file at a time. That is why the runner is deliberately not split into a faster hook:
a second entry point would be a second source of truth, and the suite is cheap
enough that the trade buys nothing. It is the same command as `bun run check`,
so nothing a commit passes can fail a manual check and vice versa. The runner
reads no stdin and has no skip switch, and exits non-zero on any failure, so the
hook blocks the commit and can never pass silently.

If the runner is ever wired into a Claude Code Stop-style hook, set
`QUALITY_GATES_RESPECT_STOP_HOOK=1` there. Claude Code re-invokes such a hook
with `STOP_HOOK_ACTIVE=true`; with both set, the runner prints `SKIP` and exits
0 instead of looping. The guard is off unless explicitly enabled, so the
pre-commit hook is never affected, and it never reads stdin, so it cannot hang.

**Documentation-only commits run only the gates that read documentation.** When every staged file is a
`*.md` file, `LICENSE`, or an image asset (`.png`, `.jpg`, `.jpeg`, `.gif`,
`.svg`, `.webp`, `.ico`, `.avif`), the hook prints a notice and runs
[`scripts/docs-gates.sh`](../scripts/docs-gates.sh) instead of the full suite. It
takes a few seconds and runs every automated gate that such a change can break:

- all the review-blocker gates (`bun scripts/review-gates.ts`): links (G2), names
  and flags (G1, G3), and G17, the only secret check on Markdown;
- the test files that read Markdown: `tests/deployment-docs.test.ts`
  (`docs/CONFIGURATION.md`, `docs/SSE_DEPLOYMENT.md`),
  `tests/deviation-records.test.ts` (`docs/API.md`), `tests/documented-parameters.test.ts`
  (`docs/TOOLS.md` and `docs/API.md` against the tool schemas) and `tests/oauth-sign-in.test.ts` (sentences pinned in
  `README.md` and `docs/AUTH.md`). They run with coverage off
  (`scripts/docs-gates.bunfig.toml`), because the per-file threshold is only
  meaningful for the whole suite. A new test that reads Markdown must be added to
  the script; `tests/docs-only-change.test.ts` fails otherwise.

The other gates would only re-test unchanged code. The rule is by extension, not by directory: Gates 13 and 16
read `docs/openapi.json`, so a commit that touches it runs the full suite,
while `docs/logo.jpg` does not. A commit that mixes docs with any other file
runs the full suite. The shortcut lives only in the hook and CI; `bun run check`
always runs everything, and Gate 5 (documentation review) still applies to a
docs-only change.

CI follows the same rule. The workflow in `.github/workflows/ci.yml` always
starts. Its first job, `changes`, runs
[`scripts/ci-code-changed.sh`](../scripts/ci-code-changed.sh), which diffs the
PR against its base (or a push against its previous tip) and prints
`code=false` only when every changed file is `*.md`, `LICENSE` or one of the
image extensions above; `docs/openapi.json` stays code. In that case it also prints
`docs=true`, which starts the `Documentation gates` job
(`scripts/docs-gates.sh`). Every other job has
`needs: changes` and `if: needs.changes.outputs.code == 'true'`, so on a
docs-only change they are skipped. The skip is deliberately a job-level `if`
and not a trigger-level `paths-ignore`: a skipped job reports a result and
counts as passing a required status check, while a workflow that never starts
leaves a required check pending forever. The hook and CI source one
dependency-free matcher,
[`scripts/docs-only-change.sh`](../scripts/docs-only-change.sh), so the rule
cannot drift; it is covered by `tests/docs-only-change.test.ts` against both
directions and both consumers. Both list paths with `git diff --no-renames`, so a
code file renamed to a `.md` or image path still counts as a code change. The script errs toward running: a new branch
(all-zero previous sha), an unknown sha or a failed diff all print `code=true`.
One caveat if you make checks required: a matrix job skipped this way
(`Test with Node.js`) reports a single unexpanded check, not one per Node
version, so require that name rather than the per-version names.

A push to a branch that already has an open PR skips the same jobs, because the
`pull_request` run for that push covers them. Pushes to the default branch and to
branches without a PR always run, and so does a push whose PR lookup fails. GitHub
starts no `pull_request` run while a PR has merge conflicts, so such a push is
tested only once the conflict is resolved.

The `Gates on Windows` job runs the whole of `bun run check` on a Windows
runner. The other jobs run on Linux, where tests skipped on Windows still count
towards the coverage floor, so they cannot catch a file that falls below it only
on Windows. The job also runs the Windows-only test in
`tests/open-browser.test.ts`, which registers a temporary per-user link type
under `HKCU\Software\Classes`, opens a link of that type with the command the
server uses for the browser, checks the whole link arrives, and deletes the
registration. It opens no browser and needs no administrator rights.

`bun run build` writes to `dist/`, which is gitignored. The runner prints it in
its output so the side effect is never a surprise.

## Gates

| # | Gate | State | Command / note |
|---|------|-------|----------------|
| 1 | All tests pass | applies | `bun test` — every test passes, 0 failing, exits **0**. (Deliberately no test/file count here: it went stale on nearly every change, so read it from the run.) `bunfig.toml` sets `[test] root = "./tests"`, so discovery never walks nested worktrees or scratch checkouts in the repo root (Bun ignores `.gitignore` for discovery) — see gate 1 below. It also sets `[test] coverageThreshold = 0.10`, read by Bun 1.4.0 as a **fraction** (0.0–1.0) enforced **per file against both % Funcs and % Lines**, not against the aggregate row; the worst file is `src/api/auth.ts` at 16.67% funcs / 11.25% lines. **Read the units before changing that number** — see gate 1 below. |
| 2 | End-to-end / acceptance tests pass | applies | `bun test tests/e2e-mcp-server.test.ts` — 0 failing, ~2s. Spawns the real `src/index.ts` as a STDIO subprocess, speaks real MCP JSON-RPC (`initialize`, `tools/list`, `tools/call`) to it over stdin/stdout, and points it at a local stub Mindbody API via `MINDBODY_API_URL`. Run by the runner as part of Gate 1's single `bun test` invocation; see Gate 2 below. |
| 3 | Linters / formatters / static analysis pass (incl. complexity ≤ 10, tests excluded) | applies | `bun run lint` (`oxlint --deny-warnings src tests scripts`) — exits 0. `.oxlintrc.json` keeps oxlint's default plugins and rules, adds `import/no-cycle`, and turns the `complexity` rule on at 10 in an override scoped to `src/` (off elsewhere, so tests and scripts are excluded). `import/no-cycle` means a module that imports its own barrel (for example `clientProfile.ts` importing `clientManagement.ts`, which re-exports it) fails the gate. Run by the runner and by CI. No formatter: see 3a. The complexity budget: see 3b. |
| 4 | New code covered by non-trivial tests | applies | manual review against [good-tests.md](good-tests.md) — the change's tests must exercise real logic paths, assert on outputs or state, and cover error paths, not just "returns without error". An assertion may depend on the implementation only in one of the four forms that reference lists. See Gate 4 below. |
| 4b | Implemented state transitions are covered | applies | manual review against [good-tests.md](good-tests.md) — enumerate the state the changed code retains across calls and enter every implemented transition with a test, or state why it is unreachable. See Gate 4b below. |
| 5 | Documentation updated | applies | manual review — `README.md`, `AGENTS.md`, and `docs/` (notably `docs/TOOLS.md` and `docs/quality-gates.md`) stay in sync with the change. |
| 6 | Type checking passes | applies | `bun run typecheck` (`tsc --noEmit`) — currently exits 0. Run by the runner. |
| 7 | Build / compile succeeds | applies | `bun run build` (`tsc && chmod +x dist/index.js`) — currently exits 0, writes gitignored `dist/`. Run by the runner. |
| 8 | Security / secrets checks pass | applies | `npm audit --audit-level=moderate` → **found 0 vulnerabilities** (exit 0), plus the fail-closed secret scan below. The audit was verified green 2026-10-15; the secret scan passed on 2026-10-17 (see Gate 8). **The secret scan half is wired into the runner and runs on every `bun run check` and every commit** — `bash scripts/secret-scan.sh .`, then an index-only guard that refuses a staged `.env*` file. The scan prints filenames only and fails closed. `npm audit` stays CI-only: it needs the registry, and a pre-commit hook must not depend on the network. |
| 9 | Change reviewed | applies | manual — peer review via `.github/PULL_REQUEST_TEMPLATE.md`, with the two process rules below: the runner ran on this diff before review, and the recorded evidence names the diff. Never a gate that always passes. |
| 10 | Tracker / ticket reconciled | **no-op** | This project uses GitHub Issues, not Jira (`.github/ISSUE_TEMPLATE/`, `docs/agents/issue-tracker.md`). There is no Jira integration to reconcile, so the Jira-specific part of this gate does not apply. Reconciling the GitHub Issue remains manual. |
| 11 | Implementation aligns with functional & technical specs | applies | manual review against [`docs/ARCHITECTURE.md`](ARCHITECTURE.md), [`docs/API.md`](API.md), and the OpenAPI spec [`docs/openapi.json`](openapi.json). Note `tests/classManagement.test.ts` already validates tool calls against `docs/openapi.json` at runtime. Every deliberate deviation from the spec listed in `docs/API.md` must have a test named for its evidence id (`D-5: …`), and no test may name an id the table does not list; `tests/deviation-records.test.ts` enforces both under Gate 1. `bun run spec:coverage` lists which spec paths the tools reach and which they do not (informational, see below Gate 13). **Spec provenance:** `docs/openapi.json` is the Mindbody public API v6 Swagger 2.0 export, fetched **unauthenticated** from `https://api.mindbodyonline.com/public/v6/swagger/doc` — the same URL `scripts/update-spec.ts` already uses. It is not a rare hand-supplied artifact: it is served publicly and matches the stored file byte for byte, so it is always recoverable by running `bun run spec:update`. That command fetches, refreshes **both** `docs/openapi.json` and `docs/openapi.lock`, and verifies the result. The file's SHA-256 is pinned in `docs/openapi.lock` (`970ffa101a254868290056081b062ee128c74b04d880190aa1605bfbb0068941`) and is enforced offline by Gate 16. The spec is **pinned, not auto-followed** — see the drift policy under Gate 16. |
| 12 | Agent skill structure validates | **retired** | **Retired 2026-11-22 — the skills it validated are no longer vendored in this repo.** `.agents/skills/` (stale vendored skills) was removed; skills now come from a machine-level install at `E:\.agents\skills`, inherited by every project via the `skills` array in `~/.config/opencode/opencode.jsonc`. Retained analysis in case skills are ever re-vendored: see gate 12 below. |
| 13 | Mandatory pagination | applies | `bun run typecheck` + `bun test tests/pagination-gate.test.ts`: every GET endpoint the spec paginates (`request.limit` + `request.offset`) must be called through `fetchAllPages` (`src/api/client.ts`). The client's paths are typed from the generated `src/api/specPaths.ts`, so a single GET on a paged path does not compile; the suite checks that file is fresh, that the escape fixtures still fail to compile, the runtime net, and that no `axios`/`fetch(`, and no dynamic `import()`/`require()` of another HTTP client, exists outside `src/api/` (shell and PowerShell scripts: rule 6). Oxlint enforces the same boundary for `fetch` used as a value, `node:https` and `undici` (`no-restricted-imports`/`no-restricted-globals`/`no-restricted-properties`). **No allowlist.** Run by the runner as part of Gate 1's `bun test` and derived from its `GATE13_PAGINATION_CHECKS` line, fail-closed; see Gate 13 below. Gate 13 reads the spec, so Gate 16 runs before it. |
| 16 | OpenAPI spec integrity | applies | `sha256` of [`docs/openapi.json`](openapi.json) must equal the value pinned in [`docs/openapi.lock`](openapi.lock). **Offline, no network, no credentials**, ~1s. Runs **second, right after Gate 8's two parts and before Gate 1** — see the positioning rationale under Gate 16. Fail-closed on four conditions (missing spec, missing lock, unparseable digest, mismatch), never skip, and the failure message names both digests and points at `bun run spec:update`. |
| 17 | Functional core / imperative shell boundary | applies | manual review — three binary criteria: dependency direction, nondeterminism behind a seam, one decode path. See Gate 17 below. |

State legend: **applies** (must pass), **no-op** (does not apply, reason
given), **gap** (should apply but not yet possible, tracked as work).

## Judgement gates (4, 4b, 9, 17)

These gates need a person reading the change. They are not in the runner; the
checklist and the done-done block in the agent-instruction files enforce them.
Gates 5 and 11 are described by their rows above.

### Gate 4 — new code is covered by non-trivial tests

The bar is [good-tests.md](good-tests.md). A test must fail under a realistic
bug and survive a behaviour-preserving refactor. An assertion may depend on the
implementation only in one of the four forms that reference lists (a boundary
exchange, unexposed state under Gate 4b, a performance or security requirement,
a declared property of the source). Full-task tests are judged differently: see
the reference.

**Fails** when a test this change adds is decorative (no named bug it would
catch), circular, vacuous or masked by its fixture, or when it breaks on a
refactor that changes no behaviour and no exception covers it.

### Gate 4b — implemented state transitions are covered

Applies when new or changed code retains state across calls (a cache, cursor,
retry counter, token, guard, dedupe set, freshness stamp or iteration budget).
The audit method is in [good-tests.md](good-tests.md): enumerate the state and
its transitions, then enter each transition with a test or state why it is
unreachable.

- **Fails** when an implemented transition in code the change touches is
  entered by no test and shown unreachable by no stated reason.
- **Gap** when the audit finds an implemented but untested transition in code
  the change does not touch: record and schedule it.
- **No-op** for stateless code; state the no-op.

### Gate 9 — the change has been reviewed

Two process rules are part of what "reviewed" requires:

- **Gate before review.** Before the first review round, run `bun run check` on
  this diff and record the result (the `RESULT:` line) in the PR. A review
  request without that record fails this gate.
- **Evidence bound to the diff.** The record names the diff it covers: the head
  commit hash, or a hash of `git diff`. Evidence describing a different base
  than the checkout does not count. Rerun the runner on the current diff before
  requesting review.

### Gate 17 — functional core / imperative shell boundary

Applies when a change adds or changes domain logic, or the modules that carry
it. MindbodyMCP has a recognizable domain core (`src/tools/`, `src/utils/`) and
an imperative shell (`src/api/`, `src/index.ts`, the transport servers). Three
binary criteria:

1. **Dependency direction.** A module that holds domain rules does not
   construct its I/O. It receives it as a parameter (`client: IMindbodyClient`,
   `now: Date`, a cache); the default wire-up lives at the edge or in a default
   parameter. A rule that reaches for the transport, the environment or the
   clock itself is a violation.
2. **Nondeterminism behind a seam.** The wall clock, environment, network and
   randomness are read in the shell and injected. Every domain rule can be
   tested deterministically without the real clock or network. Some functions
   already take an injected `now` (for example
   [../src/tools/salesHistory.ts](../src/tools/salesHistory.ts),
   [../src/utils/siteTime.ts](../src/utils/siteTime.ts) and
   [../src/tools/clientPurchases.ts](../src/tools/clientPurchases.ts)); direct
   clock reads remain in [../src/cache/index.ts](../src/cache/index.ts) and
   several tool modules. Those are pre-existing gaps, scheduled when the code is
   next touched.
3. **One decode path.** External data is decoded once where it enters; logic
   downstream works on the decoded form, and no handler returns raw external
   records around the decoder.

- **Fails** when a criterion is violated in code the change touches.
- **Gap** for a violation in code the change does not touch: record and
  schedule it.
- **No-op** for a change with no domain logic (docs, scripts, pure wiring);
  state the no-op.

## Review-blocker gates (Phase 1)

Phase 1 of the review-blocker proposal: deterministic checks for findings that
reviewers raised on MindbodyMCP changes, so they fail locally instead of in
review. The runner is [`scripts/review-gates.ts`](../scripts/review-gates.ts);
its tests are [`tests/review-gates.test.ts`](../tests/review-gates.test.ts).

### Command

```bash
bun scripts/review-gates.ts
```

[`scripts/check-gates.sh`](../scripts/check-gates.sh) runs it as one step after
Gate 16 and before Gate 1, so it fails before the test suite. `bun run check` and
the pre-commit hook both run it. It needs no network and no credentials: G22's
`npm pack --dry-run --ignore-scripts` is offline. Exit 0 means no new violation,
no stale baseline entry and no check that could not run.

Every output line is labelled `review gate G<n>`. These G-numbers belong to the
review-blocker proposal. They are not the Gate numbers in `check-gates.sh`, which
are unchanged.

### Rules the runner keeps

- **Fail closed.** A check that cannot run is `FAIL` with the reason, never a
  skip. That covers a directory that is not a git repository, a shallow clone (G1
  needs the full history), a missing or malformed baseline file, and lint setup
  that G12 cannot read (see G12 below).
- **A NO-OP states its reason.** A check with nothing to check prints `NO-OP` and
  why. The NO-OPs and gaps are listed under each check below and again at the end
  of this section.
- **Ratchet against the baseline.** Known violations live in
  [`scripts/review-gates-baseline.json`](../scripts/review-gates-baseline.json).
  Only a violation not in it fails. A baseline entry whose violation has gone also
  fails, so the file can only shrink. Each entry has `gate`, `key`, `finding` (the
  proposal's finding id) and `reason`. A name that only this file spells does not
  count as being in the code for G1 and G3. Keep entries few: each one is a violation the
  gate tolerates.
- **No secret is printed.** A finding is a file, a line, a rule and a key. The
  runner never reads a `.env` or `.env.*` file. `repo.read()` refuses it, so the
  tracked `.env.example` is not read either.
- **The workspace, not `git ls-files`.** The file set is tracked plus
  untracked-but-not-ignored, so a new file is checked before it is committed.

### Checks

- **G1, removed-name sweep.** A doc that names a file, or a constant-style
  upper-snake-case name, that was removed from `src/`, `scripts/`, `tests/`,
  `.github/`, `deploy/` or `config/` in any commit, and is absent from the
  workspace now. Removed names come from the `-` lines of `git log -p`.
  `CHANGELOG.md` is exempt, since it records removals. Gap: removed identifiers
  such as functions and types are not swept.
- **G2, path and link check, exact case.** A relative link in a markdown file
  must resolve to a workspace file or directory with exactly that case, so a
  `CLAUDE.md` link fails on the case-sensitive Linux runner while the file is
  `Claude.md`. A link that leaves the repository fails. Gap: anchors (`#heading`)
  and HTML `href` or `src` are not checked.
- **G3, documented-name sync.** Four rules. (a) A backticked upper-snake-case name in
  a doc must appear in a code file. (b) A `--flag` on a project command (`bun run`,
  `bun scripts/`, `bun src/`, `node dist/`, `bash scripts/`, `./scripts/`) must
  appear in a code file. A flag before the entry point belongs to another tool and
  is not checked, and neither is a flag right after `bun` or `bun run`, such as
  `--cwd` in `bun run --cwd <dir>`. (c) A `bun run` or `npm run` name must be a
  `package.json` script. A trailing colon is a wildcard family, such as
  `npm run node:*`. (d) A
  `MINDBODY_`, `MCP_` or `CF_ACCESS_` name that appears in `src/` must be named in
  a doc. Gaps: unbackticked names in prose are not checked, because in prose most
  are file names. Exit-code contracts are NO-OP (see below).
- **G12, lint-rule coverage.** Each rule that `.oxlintrc.json` turns on needs a
  `bad/` fixture that oxlint fails with that rule and a `good/` fixture that it
  passes, under `tests/fixtures/lint/<rule-slug>/` (the slug replaces `/` with `-`,
  so `import/no-cycle` is `import-no-cycle`). Other lint setup, such as
  `categories`, an `oxlint` key in `package.json`, or an override that enables a
  rule the base `rules` do not list. An override may relax or re-scope a base rule,
  for example to exempt a directory. Gate 13's import boundary uses that:
  `no-restricted-imports`, `no-restricted-globals` and `no-restricted-properties`
  apply to `src/` and `scripts/`, with exemptions for the sanctioned transport
  files and tests. The one pattern in finding 93 that lint does not see is a
  dynamic `import()`/`require()` of a forbidden module; Gate 13's text check in
  `tests/pagination-gate.test.ts` still covers that form.
- **G14, ignored-result lint.** In `scripts/*.sh`, a `|| true` or `|| :` always
  fails: comments are banned in `scripts/`, so handle the failure explicitly (test
  the status, or assign a fallback value). In
  `scripts/*.ts`, three rules: a statement-level `spawnSync` (its result is
  discarded), a `spawnSync` result whose `status`, `signal`, `error` or `exitCode`
  is never read, and a PowerShell native command piped to `Out-Null` in a file with
  no `$LASTEXITCODE`. Gaps: asynchronous `spawn` is not checked. The PowerShell rule matches
  one line at a time, quoted arguments included, and is a file-level heuristic. In `src/*.ts`, a statement-level call to
  `fetchAllPages(...)`, `mindbodyClient.<method>(...)` or `client.<method>(...)`
  with no `await`, `return`, assignment, explicit `void` or `.catch`/`.then` is a
  violation, because its rejection is unhandled. Gap: other promise-returning
  calls in `src/` are not detected.
- **G17, secret-in-docs lint.** In markdown fenced lines and inline code spans: a
  key-shaped name (`*API_KEY`, `*SECRET`, `*TOKEN`, `*PASSWORD`, `*PASSWD`,
  `*CREDENTIAL`, `*ACCESS_KEY`), a `--token`, `--password`, `--passwd`, `--secret`
  or `--api-key` flag, or `Bearer` followed by a literal value of 8 or more
  characters. A placeholder does not count: `<...>`, `$...`, `op://`, `your...`,
  `example`, `...`. Gap: a literal secret in prose outside a code span or fence is
  not caught.
- **G21, workspace secret scan.** Gate 8's pattern and exclusions, run over the
  workspace file set instead of `git ls-files`. Gate 8 excludes markdown, so G21
  does too. A credential-style `.env` file in the workspace fails by name only.
- **G22, release and packaging smoke.** Three rules. (a) Each `files` entry must
  match a workspace file with exactly that case. (b) Each `bin` target must be in
  the `npm pack --dry-run` list and have a shebang. A TypeScript target's shebang
  must name bun. (c) `main`, `types` and the `.` export must be in the pack list.
  Gap: `dist/` is gitignored and built by Gate 7, which runs after this step, so
  until it is built the dist entries are notes, not results. The dependency audit
  is NO-OP (below).

### NO-OPs and gaps

Labels match the runner output. A NO-OP here means the runner does not check that
part. It does not claim the part is unnecessary.

- **G12, lint-rule coverage: NO-OP** when no oxlint config exists or no rule is on
  in it, so there is nothing to verify. Finding 93's patterns are a lint gap (see
  G12 above).
- **G22, dependency audit: NO-OP.** `npm audit --audit-level=moderate` needs the
  registry. CI runs it in the Security Scan job of
  [`ci.yml`](../.github/workflows/ci.yml), so it is not run locally.
- **G22, dist entries: NO-OP until built.** Checked once `dist/` exists.
- **G21, markdown: NO-OP.** Gate 8 does not scan markdown either. G17 scans its
  command lines.
- **G2, anchors and HTML: NO-OP.** Not checked.
- **G3, exit codes: NO-OP.** Exit-code contracts named in docs are not checked.
- **G3, unbackticked names: gap.** Prose names without backticks are not checked.
- **G14, asynchronous `spawn`: NO-OP.** Only `spawnSync` and PowerShell natives are
  checked.
- **`.env.example`: not checked.** Rule 4 forbids reading `.env.*`, so no check
  compares the template with the code. The template may still list a setting
  removed from `docs/SETUP.md` in this change. A person who can read the file must
  check it and remove that line if it is there.

### Baseline

No violations are baselined: the `entries` array in
`scripts/review-gates-baseline.json` is empty. The two finding-83 issues were
fixed: the bounded review loop protocol is in this repository
([`docs/agents/review-loops.md`](agents/review-loops.md)), and every `package.json`
`files` entry matches a tracked file.

### Not in Phase 1

- G13 (finding 32) is in the RTFP-MCP repository.
- G5, G6, G20 and G26 are out of scope for this change.
- Phase 2 and Phase 3 gates are not built.
- G24 was dropped on purpose (master commit 4071ee4). It cross-checked
  call-site comment markers against rows in `docs/adr/`, and both are gone:
  the rule in [`AGENTS.md`](../AGENTS.md), "No comments, no decision records",
  forbids them. Deviation records now live in [`docs/API.md`](API.md),
  "Deliberate deviations from the spec", and `tests/deviation-records.test.ts`
  enforces them. Do not reinstate G24.

## No-ops and gaps

State every no-op and gap here with its reason, so a reader can tell "checked
and not needed" from "forgotten". The review-blocker gates' NO-OPs and gaps are
in [Review-blocker gates (Phase 1)](#review-blocker-gates-phase-1) above.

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

  **Test files run in parallel worker processes.** `bun run test` is
  `bun test ./tests --parallel=8 --timeout 30000`, and the runner calls it. Each
  file gets its own global scope, so a test must not rely on state another file
  left behind. The worker count is fixed at 8 rather than one per CPU thread,
  because several worktrees often run the gates at once. The 30s per-test limit
  replaces Bun's 5s default, which tests that spawn `git` or `bash` exceeded under
  that load. `bunfig.toml` cannot set either option, so a bare `bun test` still
  runs one file at a time. Coverage is merged across workers before the threshold
  is applied, and a worker that exits early is counted as a failure.

  **Discovery is scoped to `tests/` — do not remove `[test] root`.** `bunfig.toml`
  also sets `[test] root = "./tests"`. Without it, a bare `bun test` walks the
  entire working tree, and this repo's layout puts git worktrees *inside* the
  main checkout (`chore-spec-integrity-gate/`, `fix-sandbox-observed-behaviour/`,
  `t3-*/`). Each one was collected as another copy of the whole suite: observed
  2026-10-19 from the main checkout, **1586 tests across 47 files** with **four**
  `GATE2_E2E_RESULT` lines (75–76 tests) and **four** Gate 13 pagination sentinel
  lines (`sites=65`, `65`, `68`, `65`) — different numbers because each checkout
  was at a different commit. Anyone reading "one" count was reading whichever copy
  sorted last. Bun does **not** honour `.gitignore` for test discovery (verified:
  gitignoring a nested copy still collected it), so `root` is the only fix that
  holds for every invocation, including a bare `bun test` typed by hand and
  `bun run test`. Explicit paths still resolve as before — `bun test ./tests` and
  the opt-in live tier `bun test ./tests/live/mindbody-live.e2e.ts` both work.
  The `test` script additionally passes `./tests` as belt-and-braces.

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
  | Tool registration: the exact name set from `index.ts`, listed in `EXPECTED_TOOL_NAMES`, unique, well-formed names, non-empty descriptions | `tools/list` |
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
    with STDIO, `getLocations`, with and without `MCP_AUTH_TOKEN`; three
    concurrent clients; `getSites` with a site and with none), and
    `tests/sse-auth.test.ts` covers the bearer check and the `/info` transport type.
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
  which was Gate 6 run again rather than a linter. The only config is
  `.oxlintrc.json`, which turns on `import/no-cycle` and the `src/` complexity
  budget. Each rule the base config enables needs a
  fixture pair under `tests/fixtures/lint/` (Review-blocker gate G12); the
  complexity rule is off in the base and on only in the `src/` override, so it
  adds no fixture. No formatter is wired.
- **Gate 3b — complexity budget (applies).** Strict McCabe complexity ≤ 10 per
  function, tests excluded, no grandfathering. `.oxlintrc.json` sets
  `"complexity": "off"` in the base rules and `"complexity": ["error", 10]` in an
  override for `src/**`, so `bun run lint` enforces it on source only, and it
  runs in the runner and CI. Every function that was above 10 was split into
  named helpers, not waived: there are no disables and no file exclusions. Do
  not raise the threshold or grandfather a function; split it.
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
    worktree list cannot be read, nothing is excluded. Paths are compared as the
    running shell spells them, because on Windows git lists `C:/...` while Git Bash
    says `/c/...`. This exists because one
    branch's in-flight edit to `ci.yml` or `deploy/k8s-deployment.yaml` must not
    turn another branch's gate red on a file that is not its own.

    **A shared name is scanned, not skipped.** `grep --exclude-dir` matches on the
    **basename** anywhere under the target, so excluding a worktree would also skip
    any directory in the checkout with the same name. When there is one, the script
    prints a `::warning::` naming it and scans the worktree too. That can turn the
    gate red on another branch's file; rename the worktree directory to clear it.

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
    A test fixture that needs a credential-shaped name with a fake value writes it
    as a computed key (`["MINDBODY_API_KEY"]: "…"`): the pattern wants the name
    directly followed by `:` or `=` and a quoted value, so that shape is not a hit.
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
    git diff --cached --no-renames --diff-filter=d --name-only   # part 2 — names only, never contents
    ```

    Part 2 exists because of a gap part 1 has **by design**: the scan excludes
    `.env` and `.env.*`, since a scanner must never read a real credential file to
    prove it cannot contain one. That makes `.gitignore` the only thing keeping
    `.env.production` out of a commit, and `git add -f` defeats `.gitignore`
    silently. Part 2 refuses any staged path matching `.env` / `.env.*`, with
    `.env.example` (the one tracked `.env*` file) allowed. A staged deletion is not
    refused, so a tracked `.env*` file can be removed without bypassing the hook;
    adding, changing or renaming to one is. It reads the index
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
  bun run typecheck                        # enforces it
  bun test tests/pagination-gate.test.ts   # proves the enforcement is in place
  ```
  No network and no credentials; the suite spawns `tsc` once, on the fixtures.

  **How it is enforced: by the type checker.** `scripts/update-spec.ts`
  generates [`src/api/specPaths.ts`](../src/api/specPaths.ts) from the spec:
  `PAGED_GET_PATHS` (GETs with `request.limit` and `request.offset`),
  `SINGLE_GET_PATHS`, `POST_PATHS` and `DELETE_PATHS`, lowercased without `/public/v{version}`,
  plus their union types (a `{param}` segment accepts any string). `bun run
  spec:paths` rewrites it offline; `bun run spec:update` rewrites it with the spec.
  `IMindbodyClient` takes those types:
  - `get(url: SingleGetPath, config?)`, and an overload
    `get(url: PagedGetPath, config: { params: { Limit: number; Offset: number } })`.
    A paged path compiles only with a paging config, which in practice means
    `fetchAllPages`;
  - `fetchAllPages(client, url: PagedGetPath, …)`, so paging a non-paged path
    does not compile;
  - `post(url: PostPath, …)`;
  - `delete(url: DeletePath, config?)`;
  - `request` is private to `MindbodyApiClient`, so nothing outside the
    transport can send a raw config.

  A path the spec lacks, or one typed `string` (a template, a parameter, a
  variable), does not compile. `tsconfig.json` sets `strictBindCallApply`, so
  `client.get.bind(client)` keeps the overloads.

  **What the suite checks** (`tests/pagination-gate.test.ts`; each check is
  registered through `check()`):
  1. **Fresh.** `src/api/specPaths.ts` equals what the generator renders from
     `docs/openapi.json`, so a spec change cannot leave stale types.
  2. **Escapes stay compile errors.** [`tests/fixtures/gate13/`](../tests/fixtures/gate13/README.md)
     holds every way a read once got past the old call-site scanner (renamed
     receiver with a hoisted or a dynamic path, an aliased import,
     `this.mindbody`, a computed member, a method or `fetchAllPages` taken as a
     value, plus `still-caught.ts`), each as a `// @ts-expect-error` line. The
     suite compiles them with `tsc -p tests/fixtures/gate13/tsconfig.json` under
     src/'s options: a directive that stops erroring fails the compile.
     `ok-forms.ts` pins forms that must compile.
  3. **Runtime net.** `MindbodyApiClient` (in `request`, before anything is sent)
     and the tests' `SpecValidatingClient` (after its parameter checks) throw on
     a paged GET without `Limit` and `Offset` (`assertPagedGet`). This catches
     what the types cannot see: `(client.get as any)(…)` (`escape-cast-call.ts`)
     or a receiver typed `any`, on lines that run.
  4. **No other way out.** No `axios` and no `fetch(` in `.ts`, `.tsx`, `.js`,
     `.mjs` or `.cjs` files under `src/` or `scripts/`, outside `src/api/`,
     `scripts/update-spec.ts` (fetches the public spec) and
     `scripts/mb-auth-check.ts` (a read-only diagnostic that sends each
     credential on its own with raw axios) and `scripts/oauth-probe.ts` (the
     dev-only OAuth investigation probe: it sends an OAuth bearer token, which the
     server's client cannot carry; it reads at most one small page of a list,
     with `--key-only`). Its pure helpers live in `scripts/oauth-probe-checks.ts`,
     which sends nothing and so needs no exemption. `scripts/mb-web-login.ts` uses neither
     `axios` nor `fetch(` — it drives a browser for the dev-only sign-in recovery —
     so this rule does not reach it. Allowed
     anywhere: a type-only import
     (`import type { … } from 'axios'`, or `import { type X }` with every name
     `type`), and a call to a literal loopback `/health` URL (`127.0.0.1`,
     `localhost` or `[::1]`, optional numeric port, nothing after). A static
     check cannot prove where a loopback socket leads, and the spec has no
     `/health`, so no Mindbody read can ride the exception. Comments are ignored.
     `escape-fetch-mindbody.ts` and `escape-fetch-dynamic.ts` are checked as if
     placed in `src/tools/`. `tests/` is not scanned: its reads go to stubs.
  5. **Rule 6: shell and PowerShell scripts.** `tsc` cannot read them: every
     `*.sh` and `*.ps1` under `scripts/` must contain no
     `curl`, `wget`, `ncat`, `socat`, `telnet`, `fetch`, `axios`,
     `XMLHttpRequest`, PowerShell web or socket client (`Invoke-WebRequest`,
     `Invoke-RestMethod`, `iwr`, `irm`, `Start-BitsTransfer`, `Test-NetConnection`,
     `Net.*` classes), `/dev/tcp/`, absolute `http(s)://` URL or `mindbodyonline`
     on a non-comment line (only `#` starts a comment). The one exception is the
     sidecars' loopback health poll and URL assignments, matched as whole lines
     (`LOOPBACK_LINES` in the test): network calls only to
     `http://127.0.0.1:<port>/health`, and URL assignments to `/health` or `/mcp`,
     which send nothing. A script that uses a variable port there must keep it
     numeric. The list is checked to be non-empty (the runner, the live-tier
     launcher and the PowerShell sidecar must be in it). A script that needs any
     other network call must be rewritten as a `.ts` file under `scripts/`.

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

  **Reading ahead.** `getStaffAppointments` and `getSales` pass `pagesAhead: 4`,
  so once page one arrives, up to four pages are requested at a time
  (`src/api/pageReadAhead.ts`). `TotalResults` from page one only decides which
  offsets to request early; pages still go through the checks above in offset
  order, and the same rules end the walk. If page one is short, a later page is
  short, or an early request fails, the early pages are dropped and the walk goes
  on one page at a time from the right offset. At most 8 early requests run at
  once across the whole process. Every other caller, including the ownership
  lookup that guards appointment writes, reads one page at a time.
  The live API does honour a `Limit` above 200: `Limit=500` returned
  `RequestedLimit 500, PageSize 141, TotalResults 141`.

  **How the runner executes it.** Like Gate 2, Gate 13 is subsumed by Gate 1: the
  file is a `*.test.ts`, so the runner's single `bun test` already runs it, and
  `bun run typecheck` (Gate 6) compiles `src/` against the typed client. The
  suite prints `GATE13_PAGINATION_CHECKS passed=N total=M` from `afterAll`, and
  `scripts/check-gates.sh` derives the verdict from that line. It is fail-closed:
  sentinel missing (file renamed, deleted or excluded) → FAIL; `total` below
  `GATE13_MIN_CHECKS` in the runner (checks deleted) → FAIL; `passed != total` →
  FAIL; otherwise PASS. Raise `GATE13_MIN_CHECKS` when checks are added.

  **Runtime counterpart.** The E2E suite's `process health` block asserts that
  every GET the server sent during the session carried `Limit=200` and an
  `Offset`. That holds because every GET route the stub serves is paginated in
  the spec, so a single-GET regression on a stubbed route also fails Gate 2.

  **Known accepted escapes (residual gap).** Hand-rolled paging that passes
  `Limit` and `Offset` itself. A receiver typed `any` (`noImplicitAny` is off),
  or a cast such as `(client.get as any)(…)`: the runtime net catches it only
  when that line runs. `scripts/` is outside `tsc`'s `include`; it holds no
  Mindbody read today, and rule 4 and the runtime net cover it. Shell and
  PowerShell scripts are only held to rule 6's deny-list, so a script that
  reaches the network through an interpreter one-liner or a tool the list does
  not name (`python -c`, `nc`) would not be seen. Rule 4 is a text check for
  `axios`, `fetch(`, and a dynamic `import()`/`require()` of `undici`,
  `node-fetch`, `got`, `http`, `https`, `node:http` or `node:https`; oxlint
  additionally covers static imports of those, `fetch` used as a value,
  `globalThis.fetch` and `Bun.fetch`. The
  types check paths, not query parameters, so a call that sends a parameter the
  spec does not document passes Gate 13; that is Gate 11 work.

- **Spec coverage report — `bun run spec:coverage` (not a gate; informational).**
  Reports which [`docs/openapi.json`](openapi.json) paths `src/` calls and which
  it does not. Offline: it reads `src/` and the spec, no network, no
  credentials, well under a second. It is **not** run by `bun run check` and
  gates nothing by default; it is evidence for Gate 11 reviews and for picking
  the next endpoint to wrap.
  ```bash
  bun run spec:coverage              # informational, exits 0
  bun run spec:coverage -- --min 30  # exits 1 below 30% of spec paths covered
  SPEC_COVERAGE_MIN=30 bun run spec:coverage
  ```
  A threshold that is not a number from 0 to 100 exits 2. Output: the uncovered
  paths grouped by API tag (with their methods) and a `Summary: covered/total`
  line.

  **How it matches.** Every client call takes a spec path literal (Gate 13's
  types require it), so a spec path counts as covered when a string literal in
  `src/` names it, exactly or through a `{param}` segment. The generated
  `src/api/specPaths.ts` is skipped. The match is per path, not per method, and
  per tree, not per tool: a path written in `src/` but reached by no registered
  tool still counts. The token issue in `src/api/auth.ts` builds its URL at
  runtime, so `/usertoken/issue` is reported uncovered although every request
  depends on it. The logic and CLI are `scripts/spec-coverage.ts`, tested by
  `tests/spec-coverage.test.ts`.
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
  validates tool calls against it at runtime (Gate 1), and Gate 13 generates
  its paged/single GET path types from it. If the spec had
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
- **Not in the runner, and why.** Gates 4, 4b, 5, 9, 10, 11 and 17 need human
  judgement and are enforced by the done-done block in `AGENTS.md` (which `Claude.md` imports) and
  `.github/copilot-instructions.md` pointing at this file. Gate 12 is
  excluded for a different reason: it is retired outright — the skills it validated are no longer vendored
  in this repo (see its entry). Gate 8
  is **half** in: its secret scan and staged-`.env` guard run as the first gate of
  the runner, so every commit is covered; only `npm audit` is left out, because it
  needs the registry and CI runs it. The runner covers Gates 1, 2, 3 (lint and the
  `src/` complexity budget), 6, 7, 8, 13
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