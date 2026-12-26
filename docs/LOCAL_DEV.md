# Local development tools

The loopback sidecar, the credential probe and the fix for a refused user token. All are for a person
at a keyboard; no deployed path uses them.

## Local sidecar (dev-only)

[`scripts/mcp-sidecar.ps1`](../scripts/mcp-sidecar.ps1) (Windows, PowerShell 7) and
[`scripts/mcp-sidecar.sh`](../scripts/mcp-sidecar.sh) (macOS/Linux, bash 3.2) start the
Streamable HTTP transport on loopback with credentials resolved from 1Password at launch.
Manual use only: nothing registers at login, and the sidecar exists only while you are
working against Mindbody.

```powershell
./scripts/mcp-sidecar.ps1                      # sandbox (default), foreground, Ctrl-C to stop
./scripts/mcp-sidecar.ps1 -Profile prod        # LIVE Mindbody site
./scripts/mcp-sidecar.ps1 -Profile prod -Background
./scripts/mcp-sidecar.ps1 -Profile prod -Stop  # stop takes the same -Profile and -Port
```

```bash
./scripts/mcp-sidecar.sh
./scripts/mcp-sidecar.sh --profile prod --background
./scripts/mcp-sidecar.sh --profile prod --stop  # stop takes the same --profile and --port
```

Both start `scripts/mcp-launch.ts` as `bun run scripts/mcp-launch.ts <profile>
--transport http --port <port> --host 127.0.0.1` with `MCP_ALLOW_UNAUTHENTICATED=true`
and `MINDBODY_OP_REF_FILE` pointed at the profile's refs file. The launcher reads the
profile's 1Password service account token from the OS credential store (see
[`docs/SECRETS.md`](SECRETS.md)), resolves the refs with one short-lived `op inject`,
and starts the server itself with the token stripped from its environment; `<entry>`
is `scripts/dev-sandbox.ts` for `sandbox` and `src/index.ts` for `prod`. The port is
3000 for `sandbox` and 3001 for `prod`, so both can run at once; `-Port` or `--port`
overrides it. Why a sidecar at
all: a client that spawns `op run` itself dies 60 s after a locked vault with
`error initializing client: authorization timeout`, with nothing on screen to explain it.
Starting it separately moves that failure into a terminal you can see and keeps the
secret-holding process outside the client, which matters for clients that sandbox the
servers they spawn.

**Profiles.**

- `sandbox` (default) reads `~/.config/mindbody/sandbox.env`.
- `prod` reads `~/.config/mindbody/prod.env`, announces itself in yellow, and refuses to start if
  the file is missing — you cannot hit the live site by forgetting a flag.
- Both files hold `op://` pointers only, never values, and live outside the repo, so every
  worktree shares one copy. `MINDBODY_OP_REF_FILE` points either profile at another file.
  Create each file from its template, `config/op-refs/sandbox.env.example` or
  `config/op-refs/prod.env.example`. The production references point at a separate
  1Password item whose `MINDBODY_SITE_ID` is the live site, per
  [Repository credential policy](SECRETS.md#repository-credential-policy).
- The `sandbox` profile starts through `scripts/dev-sandbox.ts`, the same launcher as
  `dev:sandbox`, so the site is pinned to `-99` in code: any `MINDBODY_SITE_ID` in
  `sandbox.env` or its 1Password item is ignored. Only `prod` takes its site from the
  refs file.

**`op` is a development tool only.** It resolves secrets for a human at a keyboard on
this machine. The `Dockerfile` does not install it and no deployed path may require it:
hosted environments receive the same four variables as plain values from the platform
(Railway variables today, see [`docs/RAILWAY.md`](RAILWAY.md)). An `op://` reference
belongs only in a gitignored local refs file or the developer's shell. A change that makes
`src/` shell out to `op`, or that places a reference in a deployed environment variable,
is a bug.

**Operating notes.**

- Idempotent: if this profile's own sidecar already answers `/health`, it prints the URLs
  and exits 0 instead of starting a second copy. Anything else answering on the port is
  refused, because `/health` does not say which site it serves. On posix that check needs
  `lsof` and `ps -o`; without them a healthy port is refused.
- On posix, `--background` needs `curl` for its health check and refuses to start without it.
  Foreground mode does not need it.
- Port held but unhealthy → it refuses and points at `-Stop` / `--stop`, rather than
  launching into `EADDRINUSE`.
- On Windows, Hyper-V and WSL reserve port ranges that can cover 3000 and 3001 and can
  change at reboot. The sidecar then refuses before launch; pass `-Port` with a port outside
  the ranges listed by `netsh interface ipv4 show excludedportrange protocol=tcp`.
- Stop, and the idempotence check, treat a process as this profile's sidecar only when its
  command line is this profile's launcher (`scripts/mcp-launch.ts <profile>`) or server
  entry (`scripts/dev-sandbox.ts` for sandbox, `src/index.ts` for prod) with
  `--transport http` and this port. The pid file alone is not trusted: pids are reused,
  so a stale file can name an unrelated process.
- The port must be digits only. It is spliced into the loopback health URL, where a value
  such as `1@host` would name another host.
- The PowerShell sidecar sets `MCP_ALLOW_UNAUTHENTICATED=true` and `MINDBODY_OP_REF_FILE`
  only around the launch and restores the previous values afterwards. A script shares its
  caller's environment, so either left set would let a later HTTP server in the same session
  start unauthenticated or read the wrong refs file.
- Stop kills the process tree, not just the listener. The launcher spawns the server as a
  child, so killing only the listener would leave the launcher behind.
- The readiness poll is 90 s, sized for the SAT read, one `op inject` and server startup. On
  failure it prints the tail of stderr and kills what it started, so a failed launch
  cannot trip the port guard on the next attempt.
- Foreground is the default so server errors are visible. `-Background` / `--background`
  needs no prompt: the launcher reads the SAT from the OS credential store.
- On Windows, `-Background` starts the server through a hidden `cmd.exe` that owns the log
  redirection, so the recorded pid is that shell's. `Start-Process` with redirected output
  would hand the server the caller's pipe and keep a piped call open until the server stops.
- Logs and pid files: `%LOCALAPPDATA%\mindbody-mcp\` on Windows,
  `${XDG_STATE_HOME:-~/.local/state}/mindbody-mcp/` elsewhere. Nothing runtime-ish lands
  in the repo.
- Loopback and unauthenticated: the same constraints as the "Local use" section of
  [`docs/RAILWAY.md`](RAILWAY.md#local-use). Never bind beyond `127.0.0.1`, and do
  not run the `prod` profile on a shared machine.

## Checking credentials (dev-only)

Credentials rotate, and a refused token is the one failure that looks like a data
problem: the sandbox answers most client reads with an empty `200` when no staff
usertoken is attached. [`scripts/mb-auth-check.ps1`](../scripts/mb-auth-check.ps1) and
[`scripts/mb-auth-check.sh`](../scripts/mb-auth-check.sh) name the broken layer without
starting the server.

```bash
bun run mb:auth-check --client-id 100015484   # the sandbox
```

That goes through the local launcher, which reads the service account token stored by
`bun run op-sat install sandbox` and pins site `-99`, so 1Password never prompts and it works
with nobody at the keyboard. A bare `op run` in a shell without `OP_SERVICE_ACCOUNT_TOKEN` waits
for a desktop approval instead. Use it only for another set of references, with someone at the
screen:

```bash
op run --env-file .env.op-refs -- pwsh -NoProfile -File ./scripts/mb-auth-check.ps1 --client-id 12345
op run --env-file .env.op-refs -- ./scripts/mb-auth-check.sh --client-id 12345
```

Two read-only requests and a token issue (the final search makes the server client issue a second token), each with explicit headers, then two client reads for
`--client-id`: `GET /site/activationcode` (API key and `SiteId`), `POST /usertoken/issue` (source
name and password), `GET /client/clientcompleteinfo` (API key only: is that client on this site?),
and `GET /client/clients`, searched by that client's first name (last name when the first is
blank), through the server's own request path. A full `"First Last"` search is a false negative on
the sandbox (observed 2026-12-01: zero rows with a valid token, while the first name found the
client), so the probe never sends one. The search is the test that matters: a token that is issued
but not attached gets zero rows and no error, while the record read answers the same with or
without a token. The probe is
`scripts/mb-auth-check.ts`; the two wrappers only start it with bun. It prints no credential or
client name, exits `1` when a credential or the search fails or Mindbody gives no usable answer, `2` when the client is not on this
site or `--client-id` was not given, and `0` when every step passes. It needs nothing running: a
green run alongside a failing server means the server is holding values from before the fix, so
restart the sidecar.

A timeout, a 429, a server error or a reply cut off part-way is reported as `Verdict: inconclusive`.
It says nothing about the credentials: re-run the probe before changing 1Password. This holds for
every step, the site check and the client search included. When the search fails with a Mindbody
error code, the server client does not pass on the HTTP status, so the verdict is also inconclusive
and points at the code.

On Windows, run the `.sh` under Git Bash, not the `bash` from WSL — WSL does not
inherit the environment `op run` builds.

A read-only beta smoke complements that probe on a tester laptop:

```bash
op run --env-file .env.op-refs -- ./scripts/beta-smoke.sh --client-id 12345
```

It runs the probe, then starts the real `scripts/dev-sandbox.ts` over STDIO and
checks `tools/list` plus a fixed set of read-only tools (`getSites`,
`getLocations`, `getStaff`, `getClients`, `getClasses`, `getClientVisits`). The by-name
`getClients` read is the server-process staff-token proof. It writes nothing, never
writes a credential file, and never runs the write-committing live tier. See
[`docs/beta-smoke.md`](beta-smoke.md).

## Recovering a refused user token: sign the source user in (dev-only)

**Rule: when `POST /usertoken/issue` answers 403, try the browser sign-in before
anything else, then re-run the probe.** A refusal while `GET /site/activationcode`
and `GET /site/sites` are both 200 is not a code defect, a 1Password error or a
stale sidecar: the key and site are valid, so the source user is most likely
missing its staff/site link on Mindbody's side. The fix is the site's own web
sign-in as that same source user. It has happened five times (2026-11-15, 11-24,
11-27, 12-02, 12-11). Sign-in was used to recover it on 2026-11-27, 2026-12-02 and
2026-12-11; the 2026-12-02 recovery is the one recorded in full in
[`tests/live/README.md`](../tests/live/README.md), which also documents the
`DeniedAccess` variant. Sign-in is proven for `StaffMemberNotFound` only — the
2026-11-24 `DeniedAccess` cleared through credential rotation — so a
`DeniedAccess` that survives a sign-in goes to rotation or a report to Mindbody,
not to a second unmodified attempt.

```bash
# sign the sandbox source user in, then prove the token issues again
bun run mb:web-login
bun run mb:auth-check --client-id 100015484
```

`bun run mb:web-login` goes through the local launcher, so it does not prompt for 1Password. It
opens a browser window, so somebody must be at the screen. The script refuses any site other than the sandbox (`-99`) unless `--site <id>`
names it. [`scripts/mb-web-login.ts`](../scripts/mb-web-login.ts) drives the
installed Chrome through `playwright-core` (a dev dependency: it uses the local
browser, it does not download one). It opens
`https://clients.mindbodyonline.com/launch`, searches the site by
`MINDBODY_SITE_ID` (`-99` on the sandbox), selects the only result, and submits
`MINDBODY_SOURCE_NAME` / `MINDBODY_SOURCE_PASSWORD` on the sign-in page the site
redirects to. It refuses to type the password unless the sign-in page's
`subscriberId` equals `MINDBODY_SITE_ID` — which proves the launch search resolved
to the site that was asked for — and that site is either `-99` or an explicit
`--site`. A mistyped ID, or a stray production reference in the shell, therefore
cannot sign the source user into the live site by accident. Exit `0` signed in,
`1` flow failed (it prints the URL and the page's own words, with addresses and
given values masked), `2` usage or missing variable.

Two things to know before running it:

- **The credentials never leave the child environment.** The script reads them
  from the environment `op run` builds, types them into the page and prints
  neither them nor the page text that could contain them. That is deliberate: a
  browser **tool** call would put the password in the transcript, which the
  [credential policy](SECRETS.md#repository-credential-policy) forbids. With browser tools, navigate the same flow by hand, but enter the
  password through the script or a `handoff` to a person — never as a tool
  argument, and never into an agent-visible page field.
- **Run it headed (the default).** Mindbody refused the launch-page search from a
  headless browser on 2026-12-02; `--headless` exists for a machine with no
  display and may need a rerun. If the page asks for a verification code, the
  script says so and waits for a person to finish it in the open window.

A hand-driven recovery has a second, shorter entrance:
`clients.mindbodyonline.com/classic/home?studioid=-99` offers **Staff sign-in**,
which redirects to the same `signin.mindbodyonline.com` form with
`subscriberId=-99` and `staff=true` ("This sign-in is for staff only"). The
consumer "Sign In" beside it authorizes that host with `staff=False` and cannot
sign a source account in. Clear any prefilled email and password before typing: a
password manager may substitute another account and submit that. Either entrance
lands in the site `-99` business dashboard, after which `/usertoken/issue`
answers `200`; verified that way on 2026-12-11.

The repair outlived the browser closing in both observed recoveries, so it looks
server-side and no session has to be kept; the cause itself is unproven. On
production the same flow is plausible but untested: sign in only on purpose, pass
`--site <id>`, and ask the owner first. Do not "fix" a refusal by dropping the
token — API-key-only reads answer a different data set (see
`tests/auth-fail-closed.test.ts`).
