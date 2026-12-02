/**
 * Gate 13: mandatory pagination. Every Mindbody GET that docs/openapi.json pages
 * (request.limit + request.offset) is read through `fetchAllPages`, so no list is
 * silently cut to its first page. There is no allowlist.
 *
 * The type checker enforces it; this suite proves the enforcement is in place:
 *
 *   1. src/api/specPaths.ts is fresh: regenerated from docs/openapi.json it is
 *      byte-identical (`bun run spec:paths` rewrites it).
 *   2. The client takes those paths as types (src/api/client.ts): a paged path
 *      compiles only with a `Limit`/`Offset` config, i.e. through `fetchAllPages`;
 *      `fetchAllPages` takes only paged paths; a path the spec lacks, or one typed
 *      `string`, does not compile. tests/fixtures/gate13/ holds each escape the old
 *      scanner had to chase as a `// @ts-expect-error` line, compiled here with
 *      src/'s options: a directive that stops erroring fails the compile.
 *   3. A runtime net for what types cannot see (a cast, an `any` receiver):
 *      `MindbodyApiClient` and the tests' `SpecValidatingClient` throw on a paged
 *      GET without `Limit` and `Offset`, before anything is sent.
 *   4. No other way out: no `axios` or `fetch(` in src/ or scripts/ outside
 *      src/api/, scripts/update-spec.ts and the two auth probes, scripts/mb-auth-check.ts
 *      (a read-only diagnostic that sends each credential on its own) and
 *      scripts/oauth-probe.ts (sends an OAuth bearer token, which the server's client
 *      cannot carry). Allowed anywhere: a
 *      type-only axios import, and a call to a literal loopback `/health` URL
 *      (the spec has no `/health`, so no Mindbody read can ride it).
 *   5. Rule 6: shell and PowerShell scripts carry no network client, except the
 *      sidecars' own loopback lines (`LOOPBACK_LINES`).
 *
 * Known accepted escapes: hand-rolled paging that passes `Limit` and `Offset`
 * itself; a receiver typed `any` (caught by the runtime net only on lines that run).
 *
 * Every check is registered through `check()`. afterAll prints
 * `GATE13_PAGINATION_CHECKS passed=N total=M`, which scripts/check-gates.sh
 * requires, with passed == total and total at its floor, so the gate fails if
 * these checks stop running or are deleted.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import { readdirSync, readFileSync } from "fs";
import { join, relative, resolve, sep } from "path";
import { fetchAllPages, MindbodyApiClient } from "../src/api/client.js";
import { PAGED_GET_PATHS, POST_PATHS, SINGLE_GET_PATHS } from "../src/api/specPaths.js";
import { renderSpecPaths, SPEC_PATHS_FILE } from "../scripts/update-spec.js";
import { SpecValidatingClient } from "./spec-validating-client.js";

const ROOT = resolve(import.meta.dir, "..");
const FIXTURE_DIR = join(ROOT, "tests/fixtures/gate13");
const spec = JSON.parse(readFileSync(join(ROOT, "docs/openapi.json"), "utf-8"));
const GUARD = /without Limit and Offset/;

let registered = 0;
let passed = 0;
/** `it`, counted: the sentinel tells the gate runner how many checks ran and passed. */
function check(name: string, fn: () => unknown | Promise<unknown>, timeout?: number) {
  registered += 1;
  it(name, async () => {
    await fn();
    passed += 1;
  }, timeout);
}

/** Files under `dir` (recursive), as repo-relative POSIX paths, filtered by name. */
function listFiles(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf-8" })
    .map((f) => `${dir}/${f.split("\\").join("/")}`)
    .filter((f) => keep(f) && !f.includes("/node_modules/"))
    .sort();
}

// ── Rule 4: no network client in TypeScript outside the transport ─────────────

const CODE_FILE = /\.(?:ts|tsx|js|mjs|cjs)$/;
/** Where a network client is allowed: the transport, the spec fetcher and the two auth probes. */
const EXEMPT_SCRIPTS = new Set(["scripts/update-spec.ts", "scripts/mb-auth-check.ts", "scripts/oauth-probe.ts"]);
const isExempt = (rel: string) => rel.startsWith("src/api/") || EXEMPT_SCRIPTS.has(rel);
const NETWORK_CALL = /\baxios\b|\bfetch\s*\(/;
/** `import type { … } from 'axios'`, or `import { type A, type B } from 'axios'`: erased at compile time. */
const AXIOS_NAMED_IMPORT = /\bimport\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])axios\3\s*;?/g;
/** A call to a literal loopback `/health` URL: host 127.0.0.1, localhost or [::1], optional numeric port, nothing after. */
const LOOPBACK_HEALTH_CALL =
  /\b(?:fetch|axios(?:\.(?:get|head|request))?)\s*\(\s*(['"`])https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/health\1\s*(?=[,)])/g;

/** Blank a matched span but keep its newlines, so line numbers still point at the source. */
const blank = (span: string) => span.replace(/[^\n]/g, "");

/** `rel:line → text` for every network client in a TypeScript or JavaScript file. */
export function codeNetworkOffenders(rel: string, text: string): string[] {
  if (isExempt(rel)) return [];
  const live = text
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(AXIOS_NAMED_IMPORT, (m, typeKw: string | undefined, names: string) =>
      typeKw || names.split(",").every((n) => n.trim() === "" || /^type\s/.test(n.trim())) ? blank(m) : m
    )
    .replace(LOOPBACK_HEALTH_CALL, blank);
  return live.split("\n").flatMap((line, i) => (NETWORK_CALL.test(line) ? [`${rel}:${i + 1} → ${line.trim()}`] : []));
}

const codeFiles = [...listFiles("src", (f) => CODE_FILE.test(f)), ...listFiles("scripts", (f) => CODE_FILE.test(f))];

// ── Rule 5: shell and PowerShell scripts ──────────────────────────────────────

/** A network client or an absolute URL on any non-comment line. A comment cannot run, so full-line comments are skipped. */
const NETWORK_CLIENT =
  /\b(?:curl|wget|ncat|socat|telnet|fetch|axios|XMLHttpRequest|iwr|irm)\b|Invoke-(?:WebRequest|RestMethod)|Start-BitsTransfer|Test-NetConnection|\bNet\.(?:Http|Sockets|WebClient|WebRequest|HttpWebRequest)\b|\/dev\/tcp\/|https?:\/\/|mindbodyonline/i;

/**
 * The only lines that may name a client or a URL: the sidecar scripts' loopback URL
 * assignments and health polls. Each pattern matches a whole line, so no second URL, flag
 * or trailing comment can ride along. A script using a variable port must keep it numeric.
 */
const LOOPBACK_LINES = [
  // HEALTH_URL="http://127.0.0.1:$PORT/health"   $mcpUrl = "http://127.0.0.1:$Port/mcp"
  /^\$?\w+ ?= ?"http:\/\/127\.0\.0\.1:(?:\d+|\$PORT|\$Port)\/(?:health|mcp)"$/,
  /^(?:healthy\(\) \{ )?curl -fsS --max-time \d+ "http:\/\/127\.0\.0\.1:(?:\d+|\$PORT)\/health" >\/dev\/null 2>&1(?:; \})?$/,
  /^\$\w+ = Invoke-WebRequest -Uri "http:\/\/127\.0\.0\.1:(?:\d+|\$Port)\/health" -TimeoutSec \d+ -UseBasicParsing -ErrorAction Stop$/,
];

/** Whether a live line is a refused network reference. */
function offends(text: string): boolean {
  return NETWORK_CLIENT.test(text) && !LOOPBACK_LINES.some((shape) => shape.test(text.trim()));
}

function networkOffenders(files: string[]): string[] {
  const out: string[] = [];
  for (const file of files) {
    readFileSync(file, "utf-8")
      .split("\n")
      .forEach((text, i) => {
        if (/^\s*#/.test(text) || !offends(text)) return;
        out.push(`${relPosix(ROOT, file)}:${i + 1} → ${text.trim()}`);
      });
  }
  return out;
}

/** Shell and PowerShell scripts under scripts/, which `tsc` cannot read. */
const listUnparsedCode = () => listFiles("scripts", (f) => f.endsWith(".sh") || f.endsWith(".ps1")).map((f) => join(ROOT, f));
const relPosix = (from: string, to: string) => relative(from, to).split(sep).join("/");

describe("Gate 13: spec paths are generated", () => {
  check("src/api/specPaths.ts matches docs/openapi.json (run `bun run spec:paths` if not)", () => {
    expect(readFileSync(SPEC_PATHS_FILE, "utf-8")).toBe(renderSpecPaths(spec));
  });

  check("classifies paging from request.limit + request.offset, and lowercases every path", () => {
    expect(PAGED_GET_PATHS).toContain("/class/classes");
    expect(PAGED_GET_PATHS).toContain("/class/courses"); // getCoursesRequest.limit/offset
    expect(SINGLE_GET_PATHS).toContain("/class/classvisits");
    expect(SINGLE_GET_PATHS).toContain("/site/activationcode");
    expect(POST_PATHS).toContain("/crosssite/copycreditcard"); // /crossSite/ in the spec
    expect(PAGED_GET_PATHS.length).toBeGreaterThan(40);
    for (const p of [...PAGED_GET_PATHS, ...SINGLE_GET_PATHS, ...POST_PATHS]) expect(p).toBe(p.toLowerCase());
  });
});

describe("Gate 13: the type checker refuses every escape", () => {
  /** Escapes the types cannot see; each has its own named check below instead. */
  const notTyped = ["escape-cast-call.ts", "escape-fetch-dynamic.ts", "escape-fetch-mindbody.ts"];

  check("tests/fixtures/gate13 compiles under src/'s options, every @ts-expect-error used", () => {
    const tsc = spawnSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", join(FIXTURE_DIR, "tsconfig.json")], { cwd: ROOT, encoding: "utf-8" });
    expect(tsc.stdout + tsc.stderr).toBe("");
    expect(tsc.status).toBe(0);
  }, 60_000);

  check("each typed escape fixture carries a @ts-expect-error, so the compile above is not vacuous", () => {
    const typed = readdirSync(FIXTURE_DIR).filter((f) => /^(escape-|still-caught)/.test(f) && !notTyped.includes(f));
    expect(typed.length).toBeGreaterThanOrEqual(8);
    for (const f of typed) expect(readFileSync(join(FIXTURE_DIR, f), "utf-8"), f).toContain("// @ts-expect-error");
    expect(readFileSync(join(FIXTURE_DIR, "still-caught.ts"), "utf-8").match(/@ts-expect-error/g)!.length).toBeGreaterThanOrEqual(7);
  });
});

describe("Gate 13: runtime net", () => {
  const client = new MindbodyApiClient({ apiUrl: "http://127.0.0.1:1", retryDelayMs: 1 });
  const untypedGet = (c: { get: unknown }, url: string, config?: unknown) => (c.get as any).call(c, url, config);

  check("MindbodyApiClient refuses a paged GET without Limit and Offset, before sending", async () => {
    await expect(untypedGet(client, "/class/classes")).rejects.toThrow(GUARD);
    await expect(untypedGet(client, "/Class/Classes/")).rejects.toThrow(GUARD);
    await expect(untypedGet(client, "/class/classes", { params: { Limit: 200 } })).rejects.toThrow(GUARD);
  });

  check("MindbodyApiClient lets fetchAllPages and non-paged GETs through the net", async () => {
    // No credentials and no server: these fail later, at auth or the socket, never at the guard.
    const paged = await fetchAllPages(client, "/class/classes", {}, "Classes").catch((e: Error) => e);
    const single = await client.get("/class/classvisits").catch((e: Error) => e);
    for (const outcome of [paged, single]) expect(String(outcome)).not.toMatch(GUARD);
  });

  check("SpecValidatingClient refuses the same GET, and serves fetchAllPages", async () => {
    const validator = new SpecValidatingClient(spec, { Classes: [{ Id: 1 }] });
    await expect(untypedGet(validator, "/class/classes")).rejects.toThrow(GUARD);
    expect((await fetchAllPages(validator, "/class/classes", {}, "Classes")).items).toEqual([{ Id: 1 }]);
  });

  check("goes red on escape-cast-call.ts: (client.get as any)('/class/classes')", async () => {
    const { readClasses } = await import("./fixtures/gate13/escape-cast-call.js");
    await expect(readClasses()).rejects.toThrow(GUARD);
  });
});

describe("Gate 13: no network client outside the transport", () => {
  check("src/ and scripts/ carry none", () => {
    // Not vacuous: both roots are read, including the exempt files.
    expect(codeFiles).toEqual(expect.arrayContaining(["src/tools/cancelBooking.ts", "src/api/client.ts", "scripts/update-spec.ts", "scripts/oauth-probe.ts", "scripts/check.ts"]));
    expect(codeFiles.flatMap((f) => codeNetworkOffenders(f, readFileSync(join(ROOT, f), "utf-8")))).toEqual([]);
  });

  check("flags axios and fetch in src/tools/, and allows them in the transport and the three exempt scripts", () => {
    const lines = ["import axios from 'axios';", "await fetch('https://api.mindbodyonline.com/public/v6/class/classes');"];
    for (const line of lines) {
      expect(codeNetworkOffenders("src/tools/x.ts", line)).toHaveLength(1);
      expect(codeNetworkOffenders("scripts/x.ts", line)).toHaveLength(1);
      for (const exempt of ["src/api/x.ts", "scripts/update-spec.ts", "scripts/mb-auth-check.ts", "scripts/oauth-probe.ts"]) expect(codeNetworkOffenders(exempt, line)).toEqual([]);
    }
  });

  check("allows a literal loopback /health call, nothing else on loopback or built at runtime", () => {
    const ok = [
      'await fetch("http://127.0.0.1:8080/health");',
      "await fetch('http://localhost/health', { method: 'GET' });",
      "await fetch(`http://[::1]:3000/health`);",
      'await axios.get("http://127.0.0.1:8080/health");',
    ];
    const refused = [
      'await fetch("http://127.0.0.1:8080/mcp");',
      'await fetch("http://127.0.0.1.evil.test/health");',
      'await fetch("http://127.0.0.1@evil.test/health");',
      'await fetch("http://127.0.0.1:8080/health/x");',
      "await fetch(`http://127.0.0.1:${port}/health`);",
      "await fetch(url);",
      'await fetch("http://127.0.0.1:8080/health"); await fetch(url);',
    ];
    for (const line of ok) expect(codeNetworkOffenders("src/x.ts", line), line).toEqual([]);
    for (const line of refused) expect(codeNetworkOffenders("src/x.ts", line), line).toHaveLength(1);
  });

  check("allows a type-only axios import, refuses any import that brings a value", () => {
    const ok = [
      "import type { AxiosRequestConfig } from 'axios';",
      "import { type AxiosRequestConfig } from 'axios';",
      'import type {\n  AxiosInstance,\n  AxiosRequestConfig,\n} from "axios";',
      "// axios in a comment\n/* fetch(url) */",
    ];
    const refused = ["import axios from 'axios';", "import { create } from 'axios';", "import { type AxiosInstance, create } from 'axios';", "const a = await import('axios');"];
    for (const text of ok) expect(codeNetworkOffenders("src/tools/x.ts", text), text).toEqual([]);
    for (const text of refused) expect(codeNetworkOffenders("src/tools/x.ts", text), text).toHaveLength(1);
    expect(codeNetworkOffenders("src/tools/x.ts", "const a = 1;\nimport { create } from 'axios';")[0]).toStartWith("src/tools/x.ts:2 ");
  });

  for (const fixture of ["escape-fetch-mindbody.ts", "escape-fetch-dynamic.ts"]) {
    check(`goes red on ${fixture} placed in src/tools/`, () => {
      expect(codeNetworkOffenders(`src/tools/${fixture}`, readFileSync(join(FIXTURE_DIR, fixture), "utf-8")).length).toBeGreaterThan(0);
    });
  }
});

describe("Gate 13: shell and PowerShell scripts (rule 6)", () => {
  check("rule 6: shell and PowerShell scripts carry no network client", () => {
    const files = listUnparsedCode();
    // Not vacuous: the runner, the live-tier launcher and a PowerShell script are in the list.
    expect(files.map((f) => relPosix(ROOT, f))).toEqual(
      expect.arrayContaining(["scripts/check-gates.sh", "scripts/live-e2e.sh", "scripts/mcp-sidecar.ps1"])
    );
    expect(report("Network client outside the scan roots", networkOffenders(files))).toBe("");
  });

  check("rule 6 detector: flags a network client on a live line, ignores comments", () => {
    const dir = require("fs").mkdtempSync(join(require("os").tmpdir(), "gate13-sh-"));
    const quiet = join(dir, "quiet.sh");
    const loud = join(dir, "loud.sh");
    require("fs").writeFileSync(quiet, "# curl -s https://api.mindbodyonline.com/public/v6/class/classes\nbun test\n");
    require("fs").writeFileSync(loud, "bun test\ncurl -s https://api.mindbodyonline.com/public/v6/class/classes\n");
    try {
      expect(networkOffenders([quiet])).toEqual([]);
      expect(networkOffenders([loud]).map((o) => o.replace(/^.*loud\.sh/, "loud.sh").split(" → ")[0])).toEqual(["loud.sh:2"]);
    } finally {
      require("fs").rmSync(dir, { recursive: true, force: true });
    }
  });

  check("rule 6 detector: allows only the sidecars' loopback lines, refuses everything else", () => {
    const dir = require("fs").mkdtempSync(join(require("os").tmpdir(), "gate13-loop-"));
    const allowed = join(dir, "allowed.sh");
    const refused = join(dir, "refused.sh");
    require("fs").writeFileSync(allowed, [
      'HEALTH_URL="http://127.0.0.1:$PORT/health"',
      '$mcpUrl = "http://127.0.0.1:$Port/mcp"',
      'healthy() { curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; }',
      '    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop',
      "",
    ].join("\n"));
    const probe = 'curl -fsS --max-time 2 "http://127.0.0.1:8080/health" >/dev/null 2>&1';
    const cases = [
      'curl -fsS "$HEALTH_URL"',
      'curl -fsS "$TARGET" # http://127.0.0.1/', // a comment naming loopback
      'curl "http://127.0.0.1:8080/" "$TARGET"', // a second target
      `${probe} "$TARGET"`, // a target after the redirect is still a curl argument
      `${probe}; curl "$URL"`,
      'curl --resolve "localhost:443:$IP" https://localhost/',
      'curl --connect-to "127.0.0.1:80:$HOST:443" http://127.0.0.1/',
      'curl -H "Referer: http://localhost/" "$URL"',
      'curl -fsS --max-time 2 "http://127.0.0.1.evil.test/health" >/dev/null 2>&1',
      'URL="http://127.0.0.1@evil.test/health"',
      '*) curl "$URL" ;;', // a case arm, not a comment
      "Invoke-WebRequest -Uri $healthUrl",
      "irm $url",
      "$c = New-Object System.Net.WebClient",
      "for tool in op bun curl; do",
    ];
    require("fs").writeFileSync(refused, cases.join("\n"));
    try {
      expect(networkOffenders([allowed])).toEqual([]);
      expect(networkOffenders([refused]).map((o) => Number(o.match(/refused\.sh:(\d+)/)![1]))).toEqual(cases.map((_, i) => i + 1));
    } finally {
      require("fs").rmSync(dir, { recursive: true, force: true });
    }
  });
});

function report(title: string, offenders: string[]): string {
  return offenders.length === 0 ? "" : `${title}:\n  ${offenders.join("\n  ")}`;
}

afterAll(() => {
  // Consumed by scripts/check-gates.sh (Gate 13). Keep the two in step.
  console.log(`GATE13_PAGINATION_CHECKS passed=${passed} total=${registered}`);
});
