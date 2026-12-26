# Security Policy

## Supported Versions

We release patches for security vulnerabilities. Which versions are eligible for receiving such patches depends on the CVSS v3.0 Rating:

| Version | Supported          |
| ------- | ------------------ |
| 2.0.x   | :white_check_mark: |
| < 2.0   | :x:                |

## Reporting a Vulnerability

If you discover a security vulnerability within Mindbody MCP, please report it privately through [GitHub's private vulnerability reporting](https://github.com/ProfitMarkHK/MindbodyMCP/security/advisories/new). All security vulnerabilities will be promptly addressed.

Please do not report security vulnerabilities through public GitHub issues.

### What to Include

Please include the following information in your report:

- Type of issue (e.g., buffer overflow, SQL injection, cross-site scripting, etc.)
- Full paths of source file(s) related to the manifestation of the issue
- The location of the affected source code (tag/branch/commit or direct URL)
- Any special configuration required to reproduce the issue
- Step-by-step instructions to reproduce the issue
- Proof-of-concept or exploit code (if possible)
- Impact of the issue, including how an attacker might exploit the issue

### Response Timeline

- **Initial Response**: Within 48 hours
- **Status Update**: Within 5 business days
- **Resolution Timeline**: Varies based on severity
  - Critical: Within 7 days
  - High: Within 14 days
  - Medium: Within 30 days
  - Low: Within 60 days

## Security Best Practices

When using Mindbody MCP:

1. **Never commit credentials**: Always use environment variables for API keys and passwords
2. **Use HTTPS in production**: When deploying with SSE, always use SSL/TLS certificates, or terminate TLS at a reverse proxy
3. **Restrict CORS origins**: In production, set specific allowed origins instead of wildcards
4. **Authenticate every remote client**: SSE requires the `MCP_AUTH_TOKEN` bearer token off loopback; Streamable HTTP requires a Cloudflare Access JWT and refuses to start without `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`. `MCP_ALLOW_UNAUTHENTICATED=true` binds loopback only and is for local use
5. **Keep dependencies updated**: Regularly update the MCP SDK and other dependencies
6. **Monitor for vulnerabilities**: Use `npm audit` or `bun audit` regularly
7. **Rotate credentials**: Regularly rotate your Mindbody API credentials
8. **Limit permissions**: Use the principle of least privilege for API access

## Design decisions

Protections in the code that look removable but are not. Each is pinned by the named test.

- **Ownership checks do not reveal the owner.** `updateAppointment`, `cancelAppointments`, `checkoutShoppingCart` (`appointmentIds`) and `cancelEnrollmentVisits` read the record as the requested client sees it. A record that belongs to another client, or whose owner cannot be read, is reported exactly like one that does not exist ("not found for this client"), so a guessed ID cannot be used to discover whose it is. Pinned by the "another client's appointment ... without naming the owner" tests in `tests/appointmentManagement.test.ts` and "treats a visit owned by another client exactly like a missing one" in `tests/enrollmentManagement.test.ts`.
- **A rejected Cloudflare Access JWT is logged by reason, never by value.** The log names the `jose` error code so a wrong AUD or team domain can be diagnosed, and the token itself is never written. Test: `tests/http-server.test.ts`, "logs why a token was rejected, never the token itself".
- **One MCP `Server` per connection.** A single `Server` shared by concurrent clients leaks per-session state between them (advisory [GHSA-345p-7cg4-v4c7](https://github.com/advisories/GHSA-345p-7cg4-v4c7)). `createMcpServerForOneConnection` in `src/index.ts` builds a new, fully configured `Server` on every call; the SSE transport calls it once per `GET /sse` and the Streamable HTTP transport once per request. Only STDIO, a single-client transport, builds one for the life of the process. Test: `tests/sse-routing.test.ts`, "GHSA-345p-7cg4-v4c7: each session gets its own Server instance".
- **The SSE `Authorization` header is parsed without a regular expression.** The header is attacker-controlled, and CodeQL `js/polynomial-redos` flagged the backtracking pattern that used to parse it. `bearerCredentialParsedWithoutRegex` in `src/sseAuth.ts` reads it with linear string operations; keep it that way. The token is then compared in constant time (`timingSafeEqual`, after a length check). Test: `tests/sse-auth.test.ts`, "parses a long whitespace-padded header in linear time".
- **An SSE server asked for TLS never falls back to plain HTTP.** One of `MCP_SSL_CERT` and `MCP_SSL_KEY` without the other, an empty flag value, or files that do not load refuse startup (`src/sseTls.ts`), because a fallback would let the bearer token and client data travel unencrypted. Test: `tests/sse-tls.test.ts`.
- **The pasted sign-in address may pass through the chat.** With local + oauth, `completeMindbodySignIn` takes the browser's landing address as a tool argument, so the conversation holds an authorization code and an `id_token`. The code is single use and cannot be exchanged without the PKCE verifier, which stays in the server's memory, and the client secret. The `id_token` cannot call the Mindbody API, but it names the signed-in person. The tool never repeats the address, and access and refresh tokens never enter the chat. Staff who should not paste it can run `bun run signin`. Test: `tests/local-sign-in-tools.test.ts`.
- **The Claude Desktop extension cannot be switched to write.** `src/extension.ts` overwrites the mode, transport and read-only settings and drops command-line flags before the server loads, so an inherited `MCP_READ_ONLY=false` has no effect. Test: `tests/extension.test.ts`.

## Disclosure Policy

When we receive a security bug report, we will:

1. Confirm the problem and determine the affected versions
2. Audit code to find any similar problems
3. Prepare fixes for all supported versions
4. Release new security fix versions

## Comments on this Policy

If you have suggestions on how this process could be improved, please submit a pull request.