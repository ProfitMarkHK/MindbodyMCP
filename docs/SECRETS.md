# Secrets and local 1Password tooling

There are two different secrets in play, and they must not be confused:

- The **1Password service account token (SAT)** starts with `ops_`. It authorizes the
  `op` CLI on this machine. It is never a Mindbody token and never an environment
  variable for the server.
- The **Mindbody credentials** (`MINDBODY_API_KEY`, `MINDBODY_SITE_ID`,
  `MINDBODY_SOURCE_NAME`, `MINDBODY_SOURCE_PASSWORD`) live in 1Password items.
  The launcher resolves the `op://` pointers in a ref file with `op inject` at
  launch and passes the values to the server as environment variables.

The SAT stays in the operating system's credential store. The ref files contain
only pointers, never values, and are safe to back up. These scripts are
**local-only**: nothing here publishes to a platform or calls Mindbody.

## Install the SAT

Store the SAT in the OS credential store for one profile at a time:

```bash
bun run scripts/op-sat.ts install sandbox   # or: prod
```

- **macOS:** the installer reads the SAT through its own masked prompt and sends
  the whole save command to `security -i` on stdin. Nothing needs installing: no
  Swift and no Xcode Command Line Tools. It does not use the
  `security add-generic-password -w` prompt, which truncated long tokens at 128
  characters. The SAT never appears in argv or process listings. `security -i`
  truncates a line at about 4,096 characters, so the installer refuses a command
  over 4,000 characters, and any secret that is not one line of printable ASCII,
  before it stores anything.
- **Windows and Linux:** in an interactive terminal, paste the SAT at the
  masked prompt and press Enter. No Ctrl+Z is needed. When stdin is piped or
  redirected, the installer reads the SAT through EOF; use `--raw` if piping
  the output of `op service-account create <name> ...`, or its multi-line
  message will be stored as the token.
- On Linux, `secret-tool store --label ... service mindbody-op-sat account <profile>`
  is used, so `secret-tool` (libsecret) and a D-Bus session are required.
- The installer refuses empty input before it touches the store, so the token
  already stored survives. After storing, it reads the token back and fails if it
  differs from what was entered. It does not check that 1Password accepts the token: run
  `doctor` for that.
- On Windows, the token is written from stdin to
  `%LOCALAPPDATA%\mindbody-op-sat\<profile>.bin`, protected with DPAPI
  (`DataProtectionScope.CurrentUser`) and given a restrictive ACL where `icacls`
  is available. The PowerShell command receives the path through an environment
  variable, not an argument.

`read` prints the bare SAT to stdout and nothing else (no prefix, no logging).
When the OS store refuses, the error leaves out the store command's stdout and
stderr, since either could carry the token. An empty stored token is refused:
with an empty `OP_SERVICE_ACCOUNT_TOKEN`, `op` falls back to the signed-in
desktop session, which may see the prod vault.

```bash
bun run scripts/op-sat.ts read sandbox
```

`doctor` prints statuses only — `sat_readable`, `op_whoami_service_account`,
`op_vault_exact` — and never prints a value. It checks that the SAT can be read
from the OS store, that `op whoami` reports `SERVICE_ACCOUNT`, and that
`op vault list --format=json` shows exactly the expected vault:

```bash
bun run scripts/op-sat.ts doctor prod
```

Expected vaults: `MindbodyMCP Prod` for `prod`, `MindbodyMCP Sandbox` for
`sandbox`. Expected OS-store accounts: `mindbody-prod` and `mindbody-sandbox`.

## Remove the SAT

There is no `remove` command. To clear a stored token (offboarding, or retiring
a machine), use the OS tool for one profile (`sandbox` shown; or `prod`):

```bash
# macOS
security delete-generic-password -a mindbody-sandbox -s op-service-account
# Linux
secret-tool clear service mindbody-op-sat account sandbox
```

```powershell
# Windows
Remove-Item "$env:LOCALAPPDATA\mindbody-op-sat\sandbox.bin"
```

Removing the local copy does not revoke the token. Revoke it in 1Password too.

## Ref files

Copy the templates and replace the vault and item placeholders with your real
vault and item names (placeholders are deliberately left in the committed
examples). A ref file holds `op://` pointers only, never values, and is safe to
back up.

```bash
# both profiles default to ~/.config/mindbody/<profile>.env
mkdir -p ~/.config/mindbody
cp config/op-refs/sandbox.env.example ~/.config/mindbody/sandbox.env
cp config/op-refs/prod.env.example ~/.config/mindbody/prod.env
chmod 600 ~/.config/mindbody/*.env
```

```
MINDBODY_API_KEY=op://<vault>/<prod-item-name>/API_KEY
MINDBODY_SITE_ID=op://<vault>/<prod-item-name>/SITE_ID
MINDBODY_SOURCE_NAME=op://<vault>/<prod-item-name>/SOURCE_NAME
MINDBODY_SOURCE_PASSWORD=op://<vault>/<prod-item-name>/SOURCE_PASSWORD
MINDBODY_TOKEN_STORE_KEY=op://<vault>/<prod-item-name>/TOKEN_STORE_KEY
```

With `MINDBODY_CREDENTIAL=oauth` the server never reads the two source credentials or calls `/usertoken/issue`, so a ref file needs only `MINDBODY_API_KEY` and `MINDBODY_SITE_ID`, plus the OAuth client settings. Each caller's Mindbody token belongs to the server's token store, never to a ref file. A remote run needs `MINDBODY_TOKEN_STORE_DIR` and `MINDBODY_TOKEN_STORE_KEY`; the key line above is only for such a run. On Railway the directory is on the volume and the key is a platform variable.

A local + oauth run (`MINDBODY_DEPLOYMENT=local`, `MINDBODY_CREDENTIAL=oauth`, signed in with `bun run signin`) needs neither: the store defaults to `~/.mindbody-mcp/tokens`, and when `MINDBODY_TOKEN_STORE_KEY` is unset the sign-in command or the server generates a key once into `~/.mindbody-mcp/token-store.key`, outside the store directory. 1Password is optional for that mode. The local Web OAuth client's `MINDBODY_OAUTH_CLIENT_ID`, `MINDBODY_OAUTH_CLIENT_SECRET` and `MINDBODY_OAUTH_REDIRECT_URI` can be `op://` references resolved by `op run` or the launcher, or plain values in the MCP client's `env` block or a gitignored env file. Without 1Password the client secret is plain text on that machine. That is accepted for a client used only locally, whose tokens still pass the staff and site checks; use a client separate from the hosted one, so its secret never reaches staff machines. Rotating the local client's secret means creating a new client, which signs out every local user.

Run sign-in through `op run --no-masking -- bun run signin`. By default `op run` masks resolved values in the output, so the printed sign-in link carries `<concealed by 1Password>` in place of the client ID and site ID and does not work (observed 2026-12-23). The Claude Desktop extension ([INSTALL_MAC.md](INSTALL_MAC.md)) uses no `op`: Claude Desktop asks for the API key, site ID, client ID and client secret at install, stores them, and passes them to the server as environment variables. The API key and client secret are marked `sensitive` in its manifest. Give staff a 1Password vault with only those four values, never the production vault, which also holds the source login. The packed file contains no credentials.

The sandbox template uses `op://<vault>/<sandbox-item>/<FIELD>` placeholders
and omits `MINDBODY_SITE_ID`: `scripts/dev-sandbox.ts` pins the site to `-99`
regardless of the environment. It also sets
`MINDBODY_RESTRICT_TO_CONFIGURED_SITE=true`, so site lookups refuse an explicit
`siteId` other than `-99`; a multi-site API key cannot read another site's record.
An incoming `MINDBODY_SITE_ID` naming any other site is refused rather than
overridden: it means the production item's references are still in the shell, and
pinning `-99` over it would send production Source credentials to the sandbox and
hide the mix-up behind an authentication failure. `dev-sandbox.ts` imports nothing
from `src/` statically: `src/api/auth.ts` and `src/api/client.ts` read
`MINDBODY_API_URL` when they load, so the server is imported only after the
environment is pinned.

Both profiles read `~/.config/mindbody/<profile>.env` when it exists, so every
worktree and the sidecar share one copy. `MINDBODY_OP_REF_FILE` overrides the
path for either profile. A missing file stops the launch with an error that
names the expected path and the override; nothing is read from the repo.

`scripts/mcp-sidecar.sh` reads the same files, so a sidecar started from any
worktree uses this one copy. Both sidecars start the launcher with server flags
appended:
`bun run scripts/mcp-launch.ts <profile> --transport http --port <port> --host 127.0.0.1`.
They set `MINDBODY_OP_REF_FILE` to the profile's refs file and
`MCP_ALLOW_UNAUTHENTICATED=true` for loopback use. The SAT is still read from the OS
store and removed from the server's environment; the server flags are appended after
the entry and never enter the environment. A new worktree needs no copy of the refs
files: see `scripts/worktree-setup.sh` for the other local files it takes from the
main checkout.

## MCP client configuration

The launcher reads the ref file and the SAT, and runs one `op inject` with
the SAT in that process's environment only. The template — one
`KEY={{ op://... }}` line per reference, pointers only — is written to a
mode-`0600` file in a private temp directory for `op inject --in-file`, then
deleted whether `op` succeeds or fails. It is a file argument rather than stdin
because Bun's child stdin on macOS is a socket, which `op` refuses. The resolved
lines come back on stdout. `op inject` exits before the server starts. The
launcher then runs
`bun run <entry>` itself, with inherited stdio and the resolved `MINDBODY_*`
values in its environment. The server is never a child of `op`, so it never
receives the SAT. An `OP_SERVICE_ACCOUNT_TOKEN` inherited from the MCP host is
removed from the server's environment too. No credential is printed.
Child commands always run at the repo root, because MCP hosts do not guarantee a
working directory. Each resolved value is taken verbatim after `KEY=`, not
re-parsed like a ref file, since a secret may begin or end with a space or a
quote. If `op inject` fails, the launcher prints its stderr, which names the
failing reference; a literal value left in a ref file could be quoted there, so a
ref file must hold `op://` references only. The live E2E wrapper withholds that
stderr for this reason and names only the offending key.

`op run` is deliberately not used here: it passes its whole environment,
including the SAT it needs, to the command it runs, and it has no option to
withhold one variable.

Values are not validated. A missing or empty variable is refused by the server
at startup. A wrong value, including one mangled by a newline, surrounding
quotes or spaces, fails at Mindbody login.

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "mindbody-sandbox": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/MindbodyMCP/scripts/mcp-launch.ts", "sandbox"]
    }
  }
}
```

The sandbox entry needs no `env` block; the prod entry works the same way when
`~/.config/mindbody/prod.env` exists. Add an `env` block only to point a profile
at another file:

```json
{
  "mcpServers": {
    "mindbody-prod": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/MindbodyMCP/scripts/mcp-launch.ts", "prod"],
      "env": { "MINDBODY_OP_REF_FILE": "/absolute/path/to/prod-refs.env" }
    }
  }
}
```

OpenCode V2 (`command` is an array, server names live under `mcp.servers`, and
`environment` uses `{env:NAME}` substitution — not `$NAME`):

```json
{
  "mcp": {
    "servers": {
      "mindbody-prod": {
        "type": "local",
        "command": ["bun", "run", "/absolute/path/to/MindbodyMCP/scripts/mcp-launch.ts", "prod"],
        "cwd": "/absolute/path/to/MindbodyMCP",
        "environment": {
          "MINDBODY_OP_REF_FILE": "{env:MINDBODY_OP_REF_FILE}"
        }
      }
    }
  }
}
```

The launcher pins its child's cwd to the repository root itself, so MCP hosts
that ignore `cwd` still work.

Equivalent shell commands: `bun run launch:sandbox` and `bun run launch:prod`.

The launcher sets `MCP_READ_ONLY` for the server it starts. The sandbox profile
passes the shell's value through and uses `false` when it is unset or empty, so
sandbox writes work by default. The prod profile always sets `true`, even when
the shell holds `MCP_READ_ONLY=false`; it sets `false` only for
`--allow-writes --confirm-prod-writes`, and each of those flags requires the
other. `--read-only` (alias `--no-writes`) forces `true` on either profile and
cannot be combined with `--allow-writes`.

The sandbox profile can also start an allowlisted dev script in place of the
server, with the same resolved values and no SAT: `bun run scripts/mcp-launch.ts
sandbox --run <script> [args…]`. The allowlist is `DEV_SCRIPTS` in
`scripts/mcp-launch.ts`, currently only `scripts/oauth-probe.ts` (`bun run
oauth:probe`). On `prod`, `--run` also needs `--confirm-prod` before it and a
script on `PROD_DEV_SCRIPTS` (`bun run oauth:probe:prod`); without the flag it
is refused before the SAT is read. Each production run still needs the
operator's approval. The OAuth probe is allowed on prod because its only write is
the attribution contact log test, which needs a test client and deletes what it adds.
`--run` takes only an allowlisted script, so the launcher cannot run arbitrary code
with resolved credentials.

The probe can keep a signed-in staff member's OAuth access token between runs
(`--keep-token`, `--stored`, `--forget-token`). It uses the SAT's OS stores
through `secretStoreCommand` in `scripts/op-sat.ts`, in its own slot per site
(`mindbody-oauth-token`), and the token never reaches a file in the repo, argv
or the output. It expires after an hour. A new
sign-in for the same site replaces the stored token, a token within a minute of
expiry is refused, and an expired or mismatched one is deleted when it is found.
When the sign-in returns a refresh token (a Web client granted `offline_access`),
`--keep-token` also keeps it in a second slot per site
(`mindbody-oauth-refresh-token`), bound to the OAuth client ID that received it;
`--refresh-stored` sends it and keeps whatever replaces it, and `--forget-token`
deletes both. A refresh entry is deleted when it is unreadable or past an expiry
the token response stated, and kept when it belongs to another client ID.
On Linux, `--forget-token` reports "Unable to delete" when a token is not stored.
`secret-tool clear` exits 1 with no message both then and when the matching item is
in a locked keyring, so the probe does not treat that exit code as deleted. It still
tries both slots. Unlock the keyring and run it again; if it still fails, check with
`secret-tool search service mindbody-oauth-token account site-<site ID>` and the same
for `mindbody-oauth-refresh-token`. That command prints the secret it finds, so do
not run it in a shared or recorded terminal.
The store command's stdout and stderr are never printed, since either could carry
the token.

A Web OAuth client's secret reaches the probe the same way as the
credentials: as an `op://` pointer in the ref file,
`MB_OAUTH_CLIENT_SECRET=op://<vault>/<item>/<field>`. The client ID is public and
can be set in the shell, or kept beside the secret as
`MB_OAUTH_CLIENT_ID=op://<vault>/<item>/<field>`; a ref-file value wins over a
shell one. A probe run against production reads the same two keys from
`~/.config/mindbody/prod.env`, so add them to whichever ref file the profile
reads. The launcher reads those two extra keys (`DEV_RUN_REF_KEYS` in
`scripts/mcp-launch.ts`) only for a `--run` dev script, never for the server, and
refuses the file if either line holds anything but an `op://` pointer, without
echoing it. Both are resolved by the same `op inject` and passed in the child's
environment, so the secret is never in argv, a file in the repo or the output.
The older `dev`, `dev:sse`, `start:*` and `node:*` scripts remain available; they
still expect `op://` references exported directly in the shell environment.

The live E2E wrapper (`scripts/live-e2e.sh`, backed by `scripts/live-e2e.ts`) uses
the same sandbox token and reference file, but passes the resolved values to the
test process as `MINDBODY_TEST_*` instead of `MINDBODY_*`. It never reads the
prod profile, ignores `MINDBODY_OP_REF_FILE`, and has no saved credential file:
`--save` and `--no-load` are refused. Both the wrapper and its test child run with
`--no-env-file`, so a plaintext `.env` is not a credential path either. An old
saved file at the `~/.config` default, `$XDG_CONFIG_HOME`, or a
`MINDBODY_LIVE_E2E_CREDENTIAL_FILE` override is reported for deletion but never
read. Exit `2` means the wrapper refused or failed before the test tier ran,
exit `0` is a pass or `SKIP_LIVE_E2E`, and any other code came from the tier.

## Production: no `op` in production

Hosted deployments must contain **zero secret-fetch logic**. Railway service
variables or Azure Key Vault references inject plain `MINDBODY_*` variables;
`src/index.ts` reads `process.env` and never branches on platform. The Docker
image copies `src`, `tsconfig.json` and the one operator script
`scripts/token-store-admin.ts` (for [removing a person's stored token on
Railway](RAILWAY.md#removing-a-person)); neither `op` nor any other script here
is shipped.

```bash
MCP_TRANSPORT=http MCP_PORT=3000 bun run start:platform
```

`start:platform` is plain `bun run src/index.ts`, with no `op` wrapper. Set the
transport and port through your platform's variable UI.

`scripts/seed-platform-secrets.ts` is a **local admin/rotation tool only**; it
is never part of the runtime image. It resolves the `MINDBODY_*` pointers with
the launcher's `op inject` using the SAT and prints variable names only. For
`sandbox`, `MINDBODY_SITE_ID` defaults to the pinned `-99`:

```bash
RAILWAY_SERVICE=mindbody-mcp bun run scripts/seed-platform-secrets.ts railway prod
AZURE_KEYVAULT=my-vault bun run scripts/seed-platform-secrets.ts azure production
```

- Railway: `railway variable set <KEY> --stdin -s <service> -e <env> --skip-deploys`;
  the value goes to stdin. `RAILWAY_SERVICE` is required. The second CLI argument
  is the Railway environment name.
- Azure: values go to stdin and
  `az keyvault secret set --vault-name <vault> --name <secret-name> --file /dev/stdin`
  reads them from there, so no file ever holds a value, including on failure.
  The script starts `az` as `cat | az …` in `sh`: Linux cannot open `/dev/stdin`
  when it is the socket Bun gives a child process, but it can open a shell pipe.
  The value is only ever on standard input, never in an argument.
  `AZURE_KEYVAULT` is required; secret names default to `<environment>-<key-name>`
  and can be prefixed with `AZURE_SECRET_PREFIX`. Windows has no `/dev/stdin`:
  seed from macOS/Linux or WSL instead.
- The CLI environment name selects the ref-file profile: `prod`/`production` →
  `prod`, `sandbox` → `sandbox`. Any other name is refused.

## Rotation

1. Create a new 1Password service account token and reinstall it in the OS store
   (`bun run scripts/op-sat.ts install <profile>`), then run `doctor`.
2. Rotate the Mindbody fields in the 1Password items. Their vault, item and
   field names are unchanged, so the ref files need no edits.
3. Re-run the seed tool for each hosted environment so Railway service variables
   or Azure Key Vault secrets pick up the new values. Restart the deployments.
4. Revoke the old SAT.

The OAuth token store key (`MINDBODY_TOKEN_STORE_KEY`) rotates separately: a
new key makes every stored record unreadable, so each caller signs in again.
Unreadable records are removed as they are read; delete the token store directory
to clear them at once. Losing or replacing the volume does the same. To remove one
person without rotating the key, run `bun run scripts/token-store-admin.ts <email>`
where the store lives (see [Removing a person](RAILWAY.md#removing-a-person)).

Remote sign-in also reads the Web OAuth client's secret
(`MINDBODY_OAUTH_CLIENT_SECRET`) and its registered callback URL
(`MINDBODY_OAUTH_REDIRECT_URI`) as platform variables beside
`MINDBODY_OAUTH_CLIENT_ID`. The secret is sent only to Mindbody's token
endpoint; no log line or sign-in page contains the secret, the authorization
code, a token or the state value. Rotating it means signing in again, and the
callback URL must also be updated on the client in the developer portal.

No command prints a token.

## Repository credential policy

- Mindbody credentials come from 1Password at launch through `op run`. No env file is required, and one is allowed **only as a container for `op://` references**, never for values: a literal `MINDBODY_API_KEY`, `MINDBODY_SITE_ID`, `MINDBODY_SOURCE_NAME` or `MINDBODY_SOURCE_PASSWORD` belongs in no file at all — not `.env`, `.env.production`, `.env.development`, `prod.env`, `.env.op-refs*`, a compose file, or a client config. The only real secret values stored on a machine are 1Password service account tokens, in the system keychain or a DPAPI-protected file. A hosted deployment keeps values only in the platform's built-in secrets management (Railway variables, Kubernetes Secrets, Azure Key Vault). The live E2E wrapper (`scripts/live-e2e.sh` → `scripts/live-e2e.ts`) resolves sandbox values from the stored sandbox token and `op inject` into `MINDBODY_TEST_*`; it has no saved credential file, and `--save` / `--no-load` are refused ([#95](https://github.com/ProfitMarkHK/MindbodyMCP/issues/95)).
- Env files are local and gitignored: `.gitignore` covers `.env*`, with `.env.example` the one tracked file and placeholders only. A references file for a manual `op run --env-file` is named `.env.op-refs`, not `.env`, which the server itself loads. The launchers and the sidecar read `~/.config/mindbody/sandbox.env` and `prod.env` instead (see [Local sidecar](LOCAL_DEV.md#local-sidecar-dev-only)), so every worktree shares one copy. A references file is only meaningful in front of `op run --env-file <file>`; loaded directly, the server would receive the literal `op://` string.
- In shared mode `MINDBODY_API_KEY`, `MINDBODY_SITE_ID`, `MINDBODY_SOURCE_NAME` and `MINDBODY_SOURCE_PASSWORD` must be set as `op://` references, in the shell environment or in a references file passed to `op run --env-file`; `MINDBODY_CREDENTIAL=oauth` needs only `MINDBODY_API_KEY` and `MINDBODY_SITE_ID` from that list, plus the OAuth settings described in [AUTH.md](AUTH.md). The references are not secrets, but they name the vault layout, so they are never committed.
- Mindbody does not issue per-environment keys, so the sandbox and production items may hold the same API key. Keep them as separate 1Password items: the sandbox item's `MINDBODY_SITE_ID` is `-99`, and the production item's is the live site. The sandbox guard is the site pin, not the key.
- `bun run dev:sandbox` (and `dev:sandbox:sse`) pins the site to the sandbox (`-99`) and refuses an incoming `MINDBODY_SITE_ID` that names any other site. Use it for all local work and tests against the sandbox.
- `bun run dev`, `start`, `start:sse`, `start:http`, `start:prod` and `node:*` select production through the same references. Run them only on purpose. If a task truly needs a live site, state that explicitly before running one.
- The live E2E tier (`scripts/live-e2e.sh`, `tests/live/`) still reads `MINDBODY_TEST_*` names; the wrapper fills them from the sandbox 1Password item, existing shell values, or a masked prompt when a terminal is attached, and never from a file. Both the wrapper and the test child run with `--no-env-file`, so `.env` is not a credential path here; exit `2` means the wrapper refused or failed before the test tier ran, exit `0` is a pass or `SKIP_LIVE_E2E`, and any other code came from the tier. The npm dev scripts do not use that namespace. It is a human-facing guard only; the mechanical isolation is `buildLiveChildEnv` in `tests/live/live-config.ts`, which builds the child environment from the resolved test values instead of inheriting the shell's `MINDBODY_*`.
- Do not add a `MINDBODY_PROD_*` namespace. `MINDBODY_*` is the runtime contract for the published server, Docker, Railway and `.env.example`; the live tier's `MINDBODY_TEST_*` is the only second namespace. A prod prefix would break existing deployments without adding a safety property the site guard does not already provide. Production and sandbox are separated by which 1Password item the references point at, and by the `-99` site guard.
- `.env.example` is the template for people running the published server, not a credential file for this repository. It lists the same `MINDBODY_*` names with placeholders and its header says not to create a `.env` for the repo's scripts. The live tier's `MINDBODY_TEST_*` namespace is documented in `tests/live/README.md` and appears in the template only as commented names, never as values or a credential path.
- Local service account token (SAT) tooling: `op-sat` stores the SAT in the OS credential store, `launch:sandbox` / `launch:prod` use it with file-based `op://` refs, and `seed-platform-secrets` is a local admin tool. Hosted production uses `start:platform` with plain injected variables and no `op`.
