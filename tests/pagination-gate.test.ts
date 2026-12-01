/**
 * Gate 13 — mandatory pagination (deterministic, no network).
 *
 * Policy: every Mindbody GET endpoint that accepts a limit AND an offset in
 * docs/openapi.json MUST be read through `fetchAllPages` (src/api/client.ts). A
 * paginated endpoint called with a single GET silently returns page one. There
 * is no allowlist.
 *
 * Who enforces what:
 *   - The type checker. scripts/spec-paths.ts generates src/api/specPaths.ts from
 *     the spec; `IMindbodyClient.get` takes only a non-paginated path (or one page
 *     with `Limit` and `Offset`), `fetchAllPages` only a paginated one, `post` only
 *     a spec POST. tests/gate13.typetest.ts pins each refused form with
 *     `@ts-expect-error`, compiled by `bun run typecheck` (Gate 6).
 *   - A runtime guard, `assertPaged`, in `MindbodyApiClient.request` and in the
 *     test `SpecValidatingClient`: a GET on a paginated path without both `Limit`
 *     and `Offset` throws. It catches what types cannot, such as a cast.
 *   - Lint (.oxlintrc.json, Gate 3): no `axios` import and no `fetch` outside
 *     src/api/, so nothing reaches Mindbody around the typed client.
 *   - Shell and PowerShell scripts, which none of the above reads: rule 6 below.
 *
 * This file checks the pieces stay true and wired in. scripts/check-gates.sh
 * fails Gate 13 when it is missing or any test in it fails.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative, resolve, sep } from "path";
import { fetchAllPages, MindbodyApiClient } from "../src/api/client.js";
import { GET_PATHS, POST_PATHS } from "../src/api/specPaths.js";
import { readSpec, renderSpecPaths, SPEC_PATHS_FILE } from "../scripts/spec-paths.js";
import { SpecValidatingClient } from "./spec-validating-client.js";

const ROOT = resolve(__dirname, "..");
const relPosix = (to: string) => relative(ROOT, to).split(sep).join("/");
const PAGINATED = /is paginated in docs\/openapi\.json/;

function listFiles(dir: string, accept: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, accept));
    else if (entry.isFile() && accept(entry.name)) out.push(full);
  }
  return out.sort();
}

describe("Gate 13 — generated path map", () => {
  it("src/api/specPaths.ts is fresh: regenerating it from docs/openapi.json changes nothing (run: bun run spec:paths)", () => {
    expect(readFileSync(SPEC_PATHS_FILE, "utf-8")).toBe(renderSpecPaths(readSpec()));
  });

  it("an edit to docs/openapi.json that is not regenerated fails the freshness check", () => {
    const committed = readFileSync(SPEC_PATHS_FILE, "utf-8");
    const unpaged = readSpec();
    const classes = Object.keys(unpaged.paths).find((p) => p.toLowerCase().endsWith("/class/classvisits"))!;
    unpaged.paths[classes].get.parameters.push({ name: "request.limit" }, { name: "request.offset" });
    expect(renderSpecPaths(unpaged)).not.toBe(committed);
    const added = readSpec();
    added.paths["/public/v{version}/class/newendpoint"] = { post: {} };
    expect(renderSpecPaths(added)).not.toBe(committed);
  });

  it("classifies pagination from the limit and offset parameters", () => {
    expect(GET_PATHS["/class/classes"]).toBe(true);
    expect(GET_PATHS["/class/courses"]).toBe(true); // getCoursesRequest.limit/offset
    expect(GET_PATHS["/class/classvisits"]).toBe(false);
    expect(GET_PATHS["/site/activationcode"]).toBe(false);
    expect("/client/clientenrollments" in GET_PATHS).toBe(false);
    expect(Object.keys(GET_PATHS).length).toBeGreaterThan(50);
    expect(Object.values(GET_PATHS).filter(Boolean).length).toBeGreaterThan(40);
    expect(POST_PATHS).toContain("/class/addclienttoclass");
  });
});

describe("Gate 13 — runtime guard", () => {
  /** The real MindbodyApiClient, its axios instance swapped for a recorder, so no request leaves the process. */
  function recordingApiClient() {
    const sent: unknown[] = [];
    const client = new MindbodyApiClient({ apiUrl: "http://127.0.0.1:1", retryDelayMs: 1 });
    (client as any).client = {
      request: async (config: unknown) => {
        sent.push(config);
        return { data: { Classes: [{ Id: 1 }], PaginationResponse: { TotalResults: 1 } } };
      },
    };
    return { client, sent };
  }

  it("MindbodyApiClient refuses the cast escape (client.get as any)('/class/classes') before sending it", async () => {
    const { client, sent } = recordingApiClient();
    await expect((client.get as any)("/class/classes")).rejects.toThrow(PAGINATED);
    await expect((client.get as any)("/Class/Classes/", { params: { Limit: 200 } })).rejects.toThrow(PAGINATED);
    await expect(client.request({ url: "/class/classes" })).rejects.toThrow(PAGINATED);
    expect(sent).toEqual([]);
  });

  it("MindbodyApiClient lets fetchAllPages, a non-paginated GET and a POST through", async () => {
    const { client, sent } = recordingApiClient();
    expect((await fetchAllPages(client, "/class/classes", {}, "Classes")).items).toEqual([{ Id: 1 }]);
    await client.get("/class/classvisits");
    await client.post("/class/addclienttoclass", {});
    expect(sent).toHaveLength(3);
  });

  it("SpecValidatingClient refuses the same cast escape, and lets fetchAllPages through", async () => {
    const client = new SpecValidatingClient(readSpec(), { Classes: [{ Id: 1 }] });
    await expect((client.get as any)("/class/classes")).rejects.toThrow(PAGINATED);
    await expect(client.request({ url: "/class/classes" })).rejects.toThrow(PAGINATED);
    expect((await fetchAllPages(client, "/class/classes", {}, "Classes")).items).toEqual([{ Id: 1 }]);
  });
});

describe("Gate 13 — wiring", () => {
  it("bun run typecheck compiles tests/gate13.typetest.ts, and every refused form in it is a @ts-expect-error", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.scripts.typecheck).toBe("tsc -p tsconfig.typecheck.json");
    const config = JSON.parse(readFileSync(join(ROOT, "tsconfig.typecheck.json"), "utf-8"));
    expect(config.include).toContain("tests/gate13.typetest.ts");
    const directives = readFileSync(join(ROOT, "tests/gate13.typetest.ts"), "utf-8").match(/^\s*\/\/ @ts-expect-error /gm) ?? [];
    expect(directives.length).toBeGreaterThanOrEqual(11);
  });

  it("nothing imports the TypeScript compiler or oxc-parser as a library (TypeScript 7 ships only the tsc CLI)", () => {
    const files = ["src", "scripts", "tests"].flatMap((dir) => listFiles(join(ROOT, dir), (name) => /\.[cm]?[jt]sx?$/.test(name)));
    const library = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:typescript|oxc-parser)["']/;
    expect(files.filter((file) => library.test(readFileSync(file, "utf-8"))).map(relPosix)).toEqual([]);
  });
});

describe("Gate 13 — raw HTTP outside src/api/ (lint)", () => {
  // The repo's own .oxlintrc.json, run over a throwaway tree with the repo's layout
  // (override globs resolve against the config file's directory).
  const OXLINT = join(ROOT, "node_modules/.bin/oxlint");
  const SOURCE = [
    "import axios from 'axios';", // 1
    "import type { AxiosRequestConfig } from 'axios';", // 2: a type import is allowed everywhere
    "const MINDBODY_URL = 'https://api.mindbodyonline.com/public/v6/class/classes';",
    "export const raw = (url: string, config: AxiosRequestConfig) => [",
    "  axios,",
    "  fetch(MINDBODY_URL),", // 6: escape-fetch-mindbody
    "  fetch(url),", // 7: escape-fetch-dynamic
    "  globalThis.fetch(url),", // 8
    "  config,",
    "];",
    "",
  ].join("\n");

  function lint(files: string[]): string[] {
    const dir = mkdtempSync(join(tmpdir(), "gate13-lint-"));
    try {
      cpSync(join(ROOT, ".oxlintrc.json"), join(dir, ".oxlintrc.json"));
      for (const file of files) {
        mkdirSync(join(dir, file, ".."), { recursive: true });
        writeFileSync(join(dir, file), SOURCE);
      }
      const run = spawnSync(OXLINT, ["--deny-warnings", "-f", "unix", "src", "scripts"], { cwd: dir, encoding: "utf-8" });
      if (run.error) throw run.error;
      return run.stdout
        .split("\n")
        .map((line) => /^(.+?):(\d+):\d+: .*\((no-restricted-\w+)\)\]$/.exec(line))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => `${m[1]}:${m[2]} ${m[3]}`)
        .sort();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("refuses an axios import and every fetch in src/tools/, and allows the same in src/api/, scripts/update-spec.ts and scripts/mb-auth-check.ts", () => {
    expect(lint(["src/tools/raw.ts", "src/api/raw.ts", "scripts/update-spec.ts", "scripts/mb-auth-check.ts"])).toEqual([
      "src/tools/raw.ts:1 no-restricted-imports",
      "src/tools/raw.ts:6 no-restricted-globals",
      "src/tools/raw.ts:7 no-restricted-globals",
      "src/tools/raw.ts:8 no-restricted-properties",
    ]);
  });

  it("refuses the same in any other script", () => {
    expect(lint(["scripts/other.ts"])).toHaveLength(4);
  });

  it("bun run lint covers src/ and scripts/", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.scripts.lint).toMatch(/^oxlint --deny-warnings (?=.*\bsrc\b)(?=.*\bscripts\b)/);
  });
});

/**
 * Shell and PowerShell scripts under scripts/: neither the type checker nor the lint
 * reads them, so rule 6 holds them to "no network client".
 */
function listShellScripts(): string[] {
  return listFiles(join(ROOT, "scripts"), (name) => name.endsWith(".sh") || name.endsWith(".ps1"));
}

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
        out.push(`${relPosix(file)}:${i + 1} → ${text.trim()}`);
      });
  }
  return out;
}

describe("Gate 13 — shell and PowerShell scripts", () => {
  it("rule 6: shell and PowerShell scripts carry no network client", () => {
    const files = listShellScripts();
    // Not vacuous: the runner, the live-tier launcher and a PowerShell script are in the list.
    expect(files.map(relPosix)).toEqual(
      expect.arrayContaining(["scripts/check-gates.sh", "scripts/live-e2e.sh", "scripts/mcp-sidecar.ps1"])
    );
    expect(networkOffenders(files)).toEqual([]);
  });

  it("rule 6 detector: flags a network client on a live line, ignores comments", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate13-sh-"));
    const quiet = join(dir, "quiet.sh");
    const loud = join(dir, "loud.sh");
    writeFileSync(quiet, "# curl -s https://api.mindbodyonline.com/public/v6/class/classes\nbun test\n");
    writeFileSync(loud, "bun test\ncurl -s https://api.mindbodyonline.com/public/v6/class/classes\n");
    try {
      expect(networkOffenders([quiet])).toEqual([]);
      expect(networkOffenders([loud]).map((o) => o.replace(/^.*loud\.sh/, "loud.sh").split(" → ")[0])).toEqual(["loud.sh:2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rule 6 detector: allows only the sidecars' loopback lines, refuses everything else", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate13-loop-"));
    const allowed = join(dir, "allowed.sh");
    const refused = join(dir, "refused.sh");
    writeFileSync(allowed, [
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
    writeFileSync(refused, cases.join("\n"));
    try {
      expect(networkOffenders([allowed])).toEqual([]);
      expect(networkOffenders([refused]).map((o) => Number(o.match(/refused\.sh:(\d+)/)![1]))).toEqual(cases.map((_, i) => i + 1));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
