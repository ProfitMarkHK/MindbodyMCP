# Setup Guide

This guide will walk you through setting up the Mindbody MCP Server from scratch.

Setting up a staff member's Mac, read-only, with their own Mindbody login? Use the Claude Desktop extension instead: [Install in Claude Desktop on a Mac](INSTALL_MAC.md).

## Prerequisites

Before you begin, ensure you have:

- Windows 10/11, macOS, or Linux
- Administrator access (for installing Bun)
- Mindbody API credentials in a 1Password item, and the 1Password CLI (`op`)
- Claude Desktop installed
- Git (for cloning the repository)

## Step 1: Install Bun

Bun is our recommended runtime for optimal performance.

### Windows

Open PowerShell as Administrator and run:

```powershell
# Install Bun
irm bun.sh/install.ps1 | iex

# Verify installation
bun --version
```

### macOS/Linux

```bash
# Install Bun
curl -fsSL https://bun.sh/install | bash

# Verify installation
bun --version
```

### Alternative: Use Node.js

Bun is the default runtime. If you prefer Node.js 20+:

```bash
node --version
npm install
npm run node:build    # compile to dist/ (nothing builds it for you)
node dist/index.js    # or: npm run node:start (1Password), npm run node:dev (tsx, no build)
```

## Step 2: Clone the Repository

```bash
# Clone the repository
git clone https://github.com/ProfitMarkHK/MindbodyMCP.git
cd MindbodyMCP

# Install dependencies
bun install
```

## Step 3: Configure Credentials

### References, not values

Credentials come from 1Password at launch: `op run` resolves each `op://` reference and passes the value to the server as an environment variable. Set the four references in your shell, or keep them in a gitignored references file named `.env.op-refs` (or `.env.op-refs.prod`) and launch through `op run --env-file .env.op-refs -- bun run src/index.ts`. Such a file holds references only — never a credential value — and is only meaningful in front of `op run --env-file`; do not use `.env`, which the server itself loads.

```env
# Replace <vault>, <item> and the field names with your own
MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field>
MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field>
MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field>
MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field>
```

Store the four values in a 1Password item once, then use references everywhere. `.env.example` lists the optional, non-secret settings instead: site timezone and late-cancel windows, `MINDBODY_API_URL`, `CACHE_TTL_MINUTES`, transport, DNS-rebinding and Cloudflare Access variables. Do not copy that template into `.env` and fill it with credentials.

### Without 1Password

Not everyone has 1Password, and it is not required: `op` only injects environment variables before launch, and the server reads nothing else. Set the same four variables as plain values in your shell or in your MCP client's `env` block, then start the server directly (`bun run src/index.ts`) instead of through `op run`:

```env
MINDBODY_API_KEY=<your api key>
MINDBODY_SITE_ID=<your site id>
MINDBODY_SOURCE_NAME=<your source name>
MINDBODY_SOURCE_PASSWORD=<your source password>
```

Any other mechanism that puts the values in the server process's environment works too. The server also loads a `.env` file from its working directory, but a client `env` block or your shell is easier to keep out of version control. Never commit literal credentials to this or any repository, and remember read-only mode is on by default: set `MCP_READ_ONLY=false` only if you want the write tools.

### Getting Mindbody Credentials

1. **Sign up for Mindbody Developer Account**
   - Go to [developers.mindbodyonline.com](https://developers.mindbodyonline.com)
   - Create a developer account
   - Access the Partner Portal

2. **Create an App**
   - In Partner Portal, create a new app
   - Note your API Key

3. **Create Source Credentials**
   - In your app settings, create source credentials
   - These are different from your developer login
   - Save the username and password
   - The source user also needs a **staff/owner link to the site**, which web sign-in
     establishes. Without it `POST /usertoken/issue` refuses with `403` "Staff user was not
     found for this site" and every data tool fails while `tools/list` and `GET /site/sites`
     still look healthy. See [Authentication Errors](#authentication-errors).

4. **Get Site ID**
   - For testing: Use `-99` (sandbox)
   - For production: Get from your Mindbody business account

## Step 4: Test the Installation

### Run the Test Tool

```bash
# Test the connection and tool
# add --env-file .env.op-refs if the references are in a file
op run -- bun run test:tool

# You should see output like:
# Testing Mindbody MCP Server...
# Test 1: Getting schedule for "Alexia Bauer"...
# Results:
# Teacher: Alexia Bauer (ID: 100000123)
# ...
```

### Common Test Issues

| Error | Solution |
|-------|----------|
| "Missing required environment variable" | Check that all the required variables are set, and that `op run` resolved the references rather than passing `op://` strings through |
| "401 Unauthorized" | Verify your API credentials are correct |
| "Mindbody user token request failed (403): Staff user was not found for this site" | Not a credential typo — the source user is not linked to the site. Sign it in through Mindbody's web sign-in, once; see [Authentication Errors](#authentication-errors) |
| "Teacher not found" | Normal for sandbox - try a different name or check your site |
| "Connection refused" | Check internet connection and firewall settings |

## Step 5: Configure Claude Desktop

### Find Configuration File

**Windows:** open the file with **Settings > Developer > Edit Config**, so you edit the one the app reads. The folder depends on the install. An app installed as a Windows package (under `C:\Program Files\WindowsApps`) can keep it here:
```
%LOCALAPPDATA%\Claude-Data\<package family name>\claude_desktop_config.json
```

Other installs use:
```
%APPDATA%\Claude\claude_desktop_config.json
```

**macOS:**
```
~/Library/Application Support/Claude/claude_desktop_config.json
```

**Linux:**
```
~/.config/Claude/claude_desktop_config.json
```

### Edit Configuration

Add the Mindbody MCP server to your configuration:

```json
{
  "mcpServers": {
    "mindbody": {
      "command": "op",
      "args": ["run", "--", "bun", "run", "C:\\full\\path\\to\\MindbodyMCP\\src\\index.ts"],
      "env": {
        "MINDBODY_API_KEY": "op://<vault>/<item>/<api-key-field>",
        "MINDBODY_SITE_ID": "op://<vault>/<item>/<site-id-field>",
        "MINDBODY_SOURCE_NAME": "op://<vault>/<item>/<source-name-field>",
        "MINDBODY_SOURCE_PASSWORD": "op://<vault>/<item>/<source-password-field>"
      }
    }
  }
}
```

**Important Notes:**
- Use full absolute paths
- On Windows, use double backslashes (`\\`)
- Include all the required references, never their values: `op run` resolves them at launch
- Save the file with valid JSON

### Restart Claude Desktop

After saving the configuration:

1. Completely quit Claude Desktop
2. Start Claude Desktop again
3. Look for "mindbody" in the MCP servers list

## Step 5b: Configure Claude Code

Claude Code registers the server with `claude mcp add`. Register two instances: one for the sandbox and one for production. Both use user scope, so they are available in every project.

Requirements: `claude` on your PATH and Bun installed (Step 1). `bun run --cwd` runs each command from the repo folder, so it works from any directory.

### Sandbox instance (`mindbody-sandbox`)

The sandbox instance pulls its API key and Source credentials from a 1Password item of its own, separate from production. Its item's `MINDBODY_SITE_ID` is `-99`. Mindbody does not issue per-environment keys, so the sandbox item may hold the same key as production. `scripts/dev-sandbox.ts` always uses site `-99` and refuses an incoming `MINDBODY_SITE_ID` that names any other site, so this instance cannot reach a live site. It needs no env file: the references are resolved from the shell.

```bash
claude mcp add mindbody-sandbox --scope user -e MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field> -e MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field> -e MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field> -- op run -- bun run --cwd E:/MindbodyMCP scripts/dev-sandbox.ts
```

Replace `E:/MindbodyMCP` with your clone's path. Point the references at your sandbox item, not the production one.

### Production instance (`mindbody-prod`)

The production instance pulls its four required values from 1Password at launch, the same way `bun run dev` does. No production secret is stored in the repo, in any env file (references files included), or in the Claude config. The Claude config holds only `op://` references, which name a 1Password item and field but not its value. A references file is optional, and one may hold `op://` references only — never a value. The macOS Claude Desktop variant below keeps one outside the repo at `~/.config/mindbody/prod.env`.

1. Install the 1Password CLI (`op`) and turn on its desktop app integration (see [1Password setup](../README.md#1password-setup)).
2. Register the instance, replacing `<vault>`, `<item>` and the field names with your item's references (`op item get <item> --format json` lists its field IDs and labels):

   ```bash
   claude mcp add mindbody-prod --scope user -e MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field> -e MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field> -e MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field> -e MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field> -- op run -- bun run --cwd E:/MindbodyMCP src/index.ts
   ```

With desktop app integration, each launch needs a 1Password approval. An MCP server started by Claude has no terminal to show that prompt, so `op` reports `account is not signed in` and the instance fails to connect. To launch without a prompt, use a 1Password service account:

1. Move the production item to a vault of its own. Service accounts cannot read Personal or Private vaults. Moving an item gives it a new ID, so update the `op://` references afterwards.
2. Create a service account with read-only access to that vault only. Do not reuse the sandbox's service account.
3. Store its token in the macOS Keychain (you are prompted for it, so it never appears in shell history):

   ```bash
   security add-generic-password -s op-service-account -a mindbody-prod -w
   ```

4. Export the token in the launch command, before `op run`:

   ```bash
   export OP_SERVICE_ACCOUNT_TOKEN="$(security find-generic-password -s op-service-account -a mindbody-prod -w)"; exec op run -- bun run src/index.ts
   ```

#### Claude Desktop on macOS, with a references file

Claude Desktop can launch the same instance from `claude_desktop_config.json` instead of `claude mcp add`. Keep the four `op://` references in a references file outside the repo (`~/.config/mindbody/prod.env`, not `.env`), readable only by you:

```bash
mkdir -p ~/.config/mindbody
cat > ~/.config/mindbody/prod.env <<'EOF'
MINDBODY_API_KEY=op://<vault>/<item>/<api-key-field>
MINDBODY_SITE_ID=op://<vault>/<item>/<site-id-field>
MINDBODY_SOURCE_NAME=op://<vault>/<item>/<source-name-field>
MINDBODY_SOURCE_PASSWORD=op://<vault>/<item>/<source-password-field>
EOF
chmod 600 ~/.config/mindbody/prod.env
```

The file holds references, not values. Then add the server under `mcpServers`, replacing `<repo>` with the absolute path of your checkout:

```json
"mindbody-prod": {
  "command": "/bin/zsh",
  "args": [
    "-lc",
    "export PATH=\"$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; cd <repo> && export OP_SERVICE_ACCOUNT_TOKEN=\"$(security find-generic-password -s op-service-account -a mindbody-prod -w)\" && exec op run --no-masking --env-file=\"$HOME/.config/mindbody/prod.env\" -- bun run src/index.ts"
  ]
}
```

- The app starts servers with a minimal `PATH`, so the command sets one that finds `bun` and `op`, and changes into the checkout itself.
- It runs `src/index.ts` directly, so the instance serves whatever the checkout has; there is no build step. Restart it after pulling new code: quit and reopen Claude Desktop.
- Check the command resolves before restarting the app. This prints `resolved` or `unresolved` per variable, never a value:

  ```bash
  OP_SERVICE_ACCOUNT_TOKEN="$(security find-generic-password -s op-service-account -a mindbody-prod -w)" op run --env-file="$HOME/.config/mindbody/prod.env" -- sh -c 'for v in MINDBODY_API_KEY MINDBODY_SITE_ID MINDBODY_SOURCE_NAME MINDBODY_SOURCE_PASSWORD; do eval "x=\${$v}"; case "$x" in ""|op://*) echo "$v unresolved";; *) echo "$v resolved";; esac; done'
  ```

The token gives standing read access to the production credentials. Revoke it in 1Password if it leaks. The instance uses live credentials, so it can book, cancel and charge for real.

### Check both instances

```bash
claude mcp list
```

Both should show `✔ Connected`. If `mindbody-prod` shows `✘ Failed to connect`, a reference is probably wrong or 1Password has not approved the launch. Run `op read "op://<vault>/<item>/<field>"` for each reference to check it resolves.

## Step 6: Verify Integration

### Test in Claude

Try these commands in Claude:

```
"Using the mindbody tool, get Alexia Bauer's schedule for this week"

"Show me what classes John Smith is teaching tomorrow"

"List Sarah Johnson's yoga classes for next Monday"
```

### Check MCP Connection

In Claude Desktop:
1. Click the tools icon
2. Look for "mindbody" in the connected servers
3. Click on it to see available tools

## Troubleshooting

### MCP Server Not Showing in Claude

A server that is in the config but fails to connect contributes no tools, so it is missing from the tools menu. Check that it starts, not only that its entry exists.

1. **Check JSON syntax**, using the path from [Find Configuration File](#find-configuration-file)
   ```bash
   python -m json.tool "<path to claude_desktop_config.json>"
   ```

2. **Verify paths**
   - Ensure the path to `index.ts` is absolute
   - Check file exists at that location

3. **Check logs**
   - Windows: `%LOCALAPPDATA%\Claude\logs\` for a Windows package install, otherwise `%APPDATA%\Claude\logs\`. Each server has its own `mcp-server-<name>.log`
   - macOS: `~/Library/Logs/Claude/`

### Authentication Errors

1. **Verify your `op://` references resolve**
   ```bash
   # Test directly
   # add --env-file .env.op-refs if the references are in a file
   op run -- bun run test:tool
   ```

2. **Check API key permissions**
   - Log into Partner Portal
   - Verify API key is active
   - Check rate limits haven't been exceeded

3. **`403` from the user token (`StaffMemberNotFound`)**
   - Symptom: `Mindbody user token request failed (403): Staff user was not found for this
     site` on `POST /usertoken/issue`, while `tools/list` and `GET /site/sites` answer normally
     and every data tool fails.
   - Cause: the source user has no staff/owner link to the site in the `SiteId` header. The
     credentials and API key are usually fine — do not rotate them first, and never work around
     the refusal by dropping the token or sending the API key alone.
   - Fix: sign that same source email and password in through Mindbody's web sign-in, then
     retry. Scripted route: `bun run mb:web-login` (`scripts/mb-web-login.ts`), run under
     `op run` so the password stays in the child environment.
   - Manual route on the sandbox (`-99`, "API Sandbox Site"): open
     `clients.mindbodyonline.com/classic/home?studioid=-99` and choose **Staff sign-in**, not the
     consumer "Sign In" — the consumer button authorizes the same host with `staff=False` and is
     the wrong door for a source account. Submit the source credentials on
     `signin.mindbodyonline.com`, whose page says "This sign-in is for staff only". On success the
     browser lands in the site `-99` business dashboard and `POST /usertoken/issue` answers `200`
     on the next call.
   - Clear both fields before typing: a password manager can prefill a different account, and
     submitting that signs in the wrong user.
   - Verified 2026-12-11 on site `-99`: sign-in alone cleared the refusal — no password reset, no
     lockout message, same credentials. Recurrences: 2026-11-15, 11-24, 11-27, 12-02, 12-11.

### Performance Issues

1. **Use performance benchmark**
   ```bash
   bun run benchmark
   ```

2. **Check cache is working**
   - Second identical request should be faster
   - Look for cache-related output in logs

3. **Make sure you are running on Bun** (not the Node.js option)
   ```bash
   bun install
   bun run dev:sandbox
   ```

## Next Steps

1. **Explore the API**
   - Read [API documentation](./API.md)
   - Try different queries
   - Understand the response format

2. **Customize for your needs**
   - Adjust cache TTL
   - Add error handling
   - Create new tools

3. **Contribute**
   - Report issues
   - Submit pull requests
   - Share your tools

## Getting Help

- **GitHub Issues**: Report bugs or request features
- **Security reports**: see [SECURITY.md](../SECURITY.md)

Happy coding! 🎉
