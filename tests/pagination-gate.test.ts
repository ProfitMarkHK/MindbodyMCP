import { afterAll, afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import axios from "axios";
import { spawnSync } from "child_process";
import { readdirSync, readFileSync } from "fs";
import { join, relative, resolve, sep } from "path";
import { mindbodyAuth, MindbodyAuthError } from "../src/api/auth.js";
import { fetchAllPages, MindbodyApiClient } from "../src/api/client.js";
import { DELETE_PATHS, PAGED_GET_PATHS, POST_PATHS, SINGLE_GET_PATHS } from "../src/api/specPaths.js";
import { renderSpecPaths, SPEC_PATHS_FILE } from "../scripts/update-spec.js";
import { SpecValidatingClient } from "./spec-validating-client.js";
import { AUTH_SETUP_ENV, useSharedLogin } from "./support/auth-setup.js";

setDefaultTimeout(30_000);

const ROOT = resolve(import.meta.dir, "..");
const FIXTURE_DIR = join(ROOT, "tests/fixtures/gate13");
const spec = JSON.parse(readFileSync(join(ROOT, "docs/openapi.json"), "utf-8"));
const GUARD = /without Limit and Offset/;

let registered = 0;
let passed = 0;
function countedCheck(name: string, fn: () => unknown | Promise<unknown>, timeout?: number) {
  registered += 1;
  it(name, async () => {
    await fn();
    passed += 1;
  }, timeout);
}

function listFiles(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf-8" })
    .map((f) => `${dir}/${f.split("\\").join("/")}`)
    .filter((f) => keep(f) && !f.includes("/node_modules/"))
    .sort();
}

const CODE_FILE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const EXEMPT_SCRIPTS = new Set(["scripts/update-spec.ts", "scripts/mb-auth-check.ts", "scripts/oauth-probe.ts"]);
const isExempt = (rel: string) => rel.startsWith("src/api/") || EXEMPT_SCRIPTS.has(rel);
const NETWORK_CALL = /\baxios\b|\bfetch\s*\(|\b(?:import|require)\s*\(\s*(['"`])(?:undici|node-fetch|got|(?:node:)?https?)\1/;
const AXIOS_NAMED_IMPORT = /\bimport\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])axios\3\s*;?/g;
const LOOPBACK_HEALTH_CALL =
  /\b(?:fetch|axios(?:\.(?:get|head|request))?)\s*\(\s*(['"`])https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/health\1\s*(?=[,)])/g;

const blankKeepingNewlines = (span: string) => span.replace(/[^\n]/g, "");

export function codeNetworkOffenders(rel: string, text: string): string[] {
  if (isExempt(rel)) return [];
  const live = text
    .replace(/\/\*[\s\S]*?\*\//g, blankKeepingNewlines)
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(AXIOS_NAMED_IMPORT, (m, typeKw: string | undefined, names: string) =>
      typeKw || names.split(",").every((n) => n.trim() === "" || /^type\s/.test(n.trim())) ? blankKeepingNewlines(m) : m
    )
    .replace(LOOPBACK_HEALTH_CALL, blankKeepingNewlines);
  return live.split("\n").flatMap((line, i) => (NETWORK_CALL.test(line) ? [`${rel}:${i + 1} → ${line.trim()}`] : []));
}

const codeFiles = [...listFiles("src", (f) => CODE_FILE.test(f)), ...listFiles("scripts", (f) => CODE_FILE.test(f))];

const NETWORK_CLIENT =
  /\b(?:curl|wget|ncat|socat|telnet|fetch|axios|XMLHttpRequest|iwr|irm)\b|Invoke-(?:WebRequest|RestMethod)|Start-BitsTransfer|Test-NetConnection|\bNet\.(?:Http|Sockets|WebClient|WebRequest|HttpWebRequest)\b|\/dev\/tcp\/|https?:\/\/|mindbodyonline/i;

const LOOPBACK_LINES = [
  /^\$?\w+ ?= ?"http:\/\/127\.0\.0\.1:(?:\d+|\$PORT|\$Port)\/(?:health|mcp)"$/,
  /^(?:healthy\(\) \{ )?curl -fsS --max-time \d+ "http:\/\/127\.0\.0\.1:(?:\d+|\$PORT)\/health" >\/dev\/null 2>&1(?:; \})?$/,
  /^\$\w+ = Invoke-WebRequest -Uri "http:\/\/127\.0\.0\.1:(?:\d+|\$Port)\/health" -TimeoutSec \d+ -UseBasicParsing -ErrorAction Stop$/,
];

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

const listShellAndPowerShellScripts = () => listFiles("scripts", (f) => f.endsWith(".sh") || f.endsWith(".ps1")).map((f) => join(ROOT, f));
const relPosix = (from: string, to: string) => relative(from, to).split(sep).join("/");

describe("Gate 13: spec paths are generated", () => {
  countedCheck("src/api/specPaths.ts matches docs/openapi.json (run `bun run spec:paths` if not)", () => {
    expect(readFileSync(SPEC_PATHS_FILE, "utf-8")).toBe(renderSpecPaths(spec));
  });

  countedCheck("classifies paging from request.limit + request.offset, and lowercases every path", () => {
    expect(PAGED_GET_PATHS).toContain("/class/classes");
    expect(PAGED_GET_PATHS, "getCoursesRequest.limit/offset").toContain("/class/courses");
    expect(SINGLE_GET_PATHS).toContain("/class/classvisits");
    expect(SINGLE_GET_PATHS).toContain("/site/activationcode");
    expect(POST_PATHS, "spelled /crossSite/ in the spec").toContain("/crosssite/copycreditcard");
    expect(DELETE_PATHS).toContain("/client/deletecontactlog");
    expect(PAGED_GET_PATHS.length).toBeGreaterThan(40);
    for (const p of [...PAGED_GET_PATHS, ...SINGLE_GET_PATHS, ...POST_PATHS, ...DELETE_PATHS]) expect(p).toBe(p.toLowerCase());
  });
});

describe("Gate 13: the type checker refuses every escape", () => {
  const notTyped = ["escape-cast-call.ts", "escape-fetch-dynamic.ts", "escape-fetch-mindbody.ts"];

  countedCheck("tests/fixtures/gate13 compiles under src/'s options, every @ts-expect-error used", () => {
    const tsc = spawnSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", join(FIXTURE_DIR, "tsconfig.json")], { cwd: ROOT, encoding: "utf-8" });
    expect(tsc.stdout + tsc.stderr).toBe("");
    expect(tsc.status).toBe(0);
  }, 60_000);

  countedCheck("each typed escape fixture carries a @ts-expect-error, so the compile above is not vacuous", () => {
    const typed = readdirSync(FIXTURE_DIR).filter((f) => /^(escape-|still-caught)/.test(f) && !notTyped.includes(f));
    expect(typed.length).toBeGreaterThanOrEqual(8);
    for (const f of typed) expect(readFileSync(join(FIXTURE_DIR, f), "utf-8"), f).toContain("// @ts-expect-error");
    expect(readFileSync(join(FIXTURE_DIR, "still-caught.ts"), "utf-8").match(/@ts-expect-error/g)!.length).toBeGreaterThanOrEqual(7);
  });
});

const CREDENTIAL_ENV = [...AUTH_SETUP_ENV, "MINDBODY_SOURCE_NAME", "MINDBODY_SOURCE_PASSWORD"] as const;

describe("Gate 13: runtime net", () => {
  let savedEnv: Array<[string, string | undefined]> = [];
  let tokenRequest: ReturnType<typeof refuseTokenRequests>;
  const refuseTokenRequests = () => spyOn(axios, "post").mockRejectedValue(new Error("this suite must not request a token"));

  beforeEach(() => {
    savedEnv = CREDENTIAL_ENV.map((key) => [key, process.env[key]]);
    useSharedLogin();
    delete process.env.MINDBODY_SOURCE_NAME;
    delete process.env.MINDBODY_SOURCE_PASSWORD;
    mindbodyAuth.resetTokenState();
    tokenRequest = refuseTokenRequests();
  });

  afterEach(() => {
    tokenRequest.mockRestore();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const client = new MindbodyApiClient({ apiUrl: "http://127.0.0.1:1", retryDelayMs: 1 });
  const untypedGet = (c: { get: unknown }, url: string, config?: unknown) => (c.get as any).call(c, url, config);

  countedCheck("MindbodyApiClient refuses a paged GET without Limit and Offset, before sending", async () => {
    await expect(untypedGet(client, "/class/classes")).rejects.toThrow(GUARD);
    await expect(untypedGet(client, "/Class/Classes/")).rejects.toThrow(GUARD);
    await expect(untypedGet(client, "/class/classes", { params: { Limit: 200 } })).rejects.toThrow(GUARD);
  });

  countedCheck("MindbodyApiClient lets fetchAllPages and non-paged GETs through the net (with no source credentials they stop at auth, never at the guard, and send nothing)", async () => {
    const paged = await fetchAllPages(client, "/class/classes", {}, "Classes").catch((e: Error) => e);
    const single = await client.get("/class/classvisits").catch((e: Error) => e);
    for (const outcome of [paged, single]) expect(outcome).toBeInstanceOf(MindbodyAuthError);
    expect(tokenRequest).not.toHaveBeenCalled();
  });

  countedCheck("SpecValidatingClient refuses the same GET, and serves fetchAllPages", async () => {
    const validator = new SpecValidatingClient(spec, { Classes: [{ Id: 1 }] });
    await expect(untypedGet(validator, "/class/classes")).rejects.toThrow(GUARD);
    expect((await fetchAllPages(validator, "/class/classes", {}, "Classes")).items).toEqual([{ Id: 1 }]);
  });

  countedCheck("goes red on escape-cast-call.ts: (client.get as any)('/class/classes')", async () => {
    const { readClasses } = await import("./fixtures/gate13/escape-cast-call.js");
    await expect(readClasses()).rejects.toThrow(GUARD);
  });
});

describe("Gate 13: no network client outside the transport", () => {
  countedCheck("src/ and scripts/ carry none", () => {
    expect(codeFiles, "not vacuous: both roots are read, including the exempt files").toEqual(expect.arrayContaining(["src/tools/cancelBooking.ts", "src/api/client.ts", "scripts/update-spec.ts", "scripts/oauth-probe.ts", "scripts/check.ts"]));
    expect(codeFiles.flatMap((f) => codeNetworkOffenders(f, readFileSync(join(ROOT, f), "utf-8")))).toEqual([]);
  });

  countedCheck("flags axios and fetch in src/tools/, and allows them in the transport and the three exempt scripts", () => {
    const lines = ["import axios from 'axios';", "await fetch('https://api.mindbodyonline.com/public/v6/class/classes');"];
    for (const line of lines) {
      expect(codeNetworkOffenders("src/tools/x.ts", line)).toHaveLength(1);
      expect(codeNetworkOffenders("scripts/x.ts", line)).toHaveLength(1);
      for (const exempt of ["src/api/x.ts", "scripts/update-spec.ts", "scripts/mb-auth-check.ts", "scripts/oauth-probe.ts"]) expect(codeNetworkOffenders(exempt, line)).toEqual([]);
    }
  });

  countedCheck("allows a literal loopback /health call, nothing else on loopback or built at runtime", () => {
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

  countedCheck("allows a type-only axios import, refuses any import that brings a value", () => {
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

  countedCheck("refuses a dynamic import or require of another HTTP client, which lint's import rules do not see", () => {
    const refused = [
      "const { request } = await import('undici');",
      'const https = await import("node:https");',
      "const http = require('http');",
      "const fetchLike = require(`node-fetch`);",
      "const got = await import('got');",
    ];
    const ok = ["const fs = await import('node:fs');", "const h = require('./https-helpers');", "const g = await import('gotcha');"];
    for (const text of refused) expect(codeNetworkOffenders("src/tools/x.ts", text), text).toHaveLength(1);
    for (const text of ok) expect(codeNetworkOffenders("src/tools/x.ts", text), text).toEqual([]);
    expect(codeNetworkOffenders("src/api/x.ts", refused[0])).toEqual([]);
  });

  for (const fixture of ["escape-fetch-mindbody.ts", "escape-fetch-dynamic.ts"]) {
    countedCheck(`goes red on ${fixture} placed in src/tools/`, () => {
      expect(codeNetworkOffenders(`src/tools/${fixture}`, readFileSync(join(FIXTURE_DIR, fixture), "utf-8")).length).toBeGreaterThan(0);
    });
  }
});

describe("Gate 13: shell and PowerShell scripts (rule 6)", () => {
  countedCheck("rule 6: shell and PowerShell scripts carry no network client", () => {
    const files = listShellAndPowerShellScripts();
    expect(files.map((f) => relPosix(ROOT, f)), "not vacuous: the runner, the live-tier launcher and a PowerShell script are in the list").toEqual(
      expect.arrayContaining(["scripts/check-gates.sh", "scripts/live-e2e.sh", "scripts/mcp-sidecar.ps1"])
    );
    expect(report("Network client outside the scan roots", networkOffenders(files))).toBe("");
  });

  countedCheck("rule 6 detector: flags a network client on a live line, ignores comments", () => {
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

  countedCheck("rule 6 detector: allows only the sidecars' loopback lines, refuses everything else", () => {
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
    const trailingCommentNamingLoopback = 'curl -fsS "$TARGET" # http://127.0.0.1/';
    const secondTarget = 'curl "http://127.0.0.1:8080/" "$TARGET"';
    const targetAfterRedirectIsStillACurlArgument = `${probe} "$TARGET"`;
    const caseArmNotAComment = '*) curl "$URL" ;;';
    const cases = [
      'curl -fsS "$HEALTH_URL"',
      trailingCommentNamingLoopback,
      secondTarget,
      targetAfterRedirectIsStillACurlArgument,
      `${probe}; curl "$URL"`,
      'curl --resolve "localhost:443:$IP" https://localhost/',
      'curl --connect-to "127.0.0.1:80:$HOST:443" http://127.0.0.1/',
      'curl -H "Referer: http://localhost/" "$URL"',
      'curl -fsS --max-time 2 "http://127.0.0.1.evil.test/health" >/dev/null 2>&1',
      'URL="http://127.0.0.1@evil.test/health"',
      caseArmNotAComment,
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

const gate13Sentinel = (passedChecks: number, totalChecks: number) => `GATE13_PAGINATION_CHECKS passed=${passedChecks} total=${totalChecks}`;
const CHECK_GATES_SENTINEL_PATTERN = "^GATE13_PAGINATION_CHECKS passed=[0-9]+ total=[0-9]+$";

describe("Gate 13: the result line scripts/check-gates.sh reads", () => {
  it("is printed in the exact shape check-gates.sh greps for", () => {
    expect(readFileSync(join(ROOT, "scripts/check-gates.sh"), "utf-8")).toContain(`'${CHECK_GATES_SENTINEL_PATTERN}'`);
    expect(gate13Sentinel(12, 34)).toMatch(new RegExp(CHECK_GATES_SENTINEL_PATTERN));
  });
});

afterAll(() => {
  console.log(gate13Sentinel(passed, registered));
});
