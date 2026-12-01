/**
 * `bun run spec:coverage` (scripts/spec-coverage.ts). The literal matching is
 * tested on inline sources; the report against the real tree is checked for
 * shape, not for exact numbers, so adding an endpoint never breaks this suite.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import { join, resolve } from "path";
import {
  buildCoverage,
  computeCoverage,
  formatReport,
  loadSpecPaths,
  matchSpecPath,
  parseThreshold,
  pathLiterals,
} from "../scripts/spec-coverage.js";

const ROOT = resolve(__dirname, "..");
const specPaths = loadSpecPaths();

const SOURCE = [
  "/**",
  " * Reads '/staff/staff' — a JSDoc mention, not a call.",
  " */",
  "// client.get('/site/locations') in a comment",
  "export const classes = () => fetchAllPages(client, '/class/classes', {}, 'Classes');",
  'export const book = () => client.post("/class/addclienttoclass", {});',
  "export const site = () => client.get(`/site/sites`);",
  "export const dynamic = (id: string) => client.get(`/class/${id}`);",
  "export const unknown = () => client.get('/class/nosuchpath');",
  "",
].join("\n");

describe("spec:coverage — path literals", () => {
  it("collects quoted '/…' literals in code, and skips comments and interpolated templates", () => {
    expect(pathLiterals(SOURCE)).toEqual(["/class/classes", "/class/addclienttoclass", "/site/sites", "/class/nosuchpath"]);
  });
});

describe("spec:coverage — report", () => {
  const report = buildCoverage(specPaths, pathLiterals(SOURCE));

  it("counts a spec path covered when a literal names it, and ignores literals the spec lacks", () => {
    expect(report.coveredPaths).toBe(3); // /class/classes, /class/addclienttoclass, /site/sites
    expect(report.totalPaths).toBe(specPaths.size);
    expect(report.percent).toBeCloseTo((3 / specPaths.size) * 100, 6);
  });

  it("groups uncovered paths by tag, and the tag totals add up to the spec", () => {
    const klass = report.byTag.find((r) => r.tag === "Class")!;
    expect(klass.covered).toBe(2);
    expect(klass.uncovered.map((p) => p.path)).not.toContain("/class/classes");
    expect(klass.uncovered.map((p) => p.path)).toContain("/class/classvisits");
    expect(report.byTag.reduce((n, r) => n + r.total, 0)).toBe(report.totalPaths);
    expect(report.byTag.reduce((n, r) => n + r.covered, 0)).toBe(report.coveredPaths);
  });

  it("prints the tag groups and a covered-vs-total summary", () => {
    const text = formatReport(report, 25);
    expect(text).toContain("Uncovered paths by tag:");
    expect(text).toMatch(/^ {2}Class \(2\/\d+ covered\)$/m);
    expect(text).toContain(`Summary: 3/${specPaths.size} spec paths covered`);
    expect(text).toContain("threshold 25%");
  });
});

describe("spec:coverage — spec matching", () => {
  it("matches exact paths case-insensitively, `{param}` templates, and nothing else", () => {
    expect(matchSpecPath(specPaths, "/Class/Classes/")).toBe("/class/classes");
    expect(matchSpecPath(specPaths, "/pickaspot/v1/class/123")).toBe("/pickaspot/v1/class/{classid}");
    expect(matchSpecPath(specPaths, "/pickaspot/v1/class/123/extra")).toBeNull();
    expect(matchSpecPath(specPaths, "/class/nosuchpath")).toBeNull();
  });

  it("loads every spec path with its first tag and its methods", () => {
    expect(specPaths.size).toBeGreaterThan(100);
    expect(specPaths.get("/class/classes")).toEqual({ path: "/class/classes", tag: "Class", methods: ["get"] });
  });
});

describe("spec:coverage — threshold", () => {
  it("defaults to 0 (informational), reads SPEC_COVERAGE_MIN, and --min wins", () => {
    expect(parseThreshold([], {})).toBe(0);
    expect(parseThreshold([], { SPEC_COVERAGE_MIN: "30" })).toBe(30);
    expect(parseThreshold(["--min", "12.5"], { SPEC_COVERAGE_MIN: "30" })).toBe(12.5);
    expect(parseThreshold(["--min=40"], {})).toBe(40);
  });

  it("rejects a threshold that is not a percentage", () => {
    expect(() => parseThreshold(["--min", "abc"], {})).toThrow(/0 to 100/);
    expect(() => parseThreshold(["--min=101"], {})).toThrow(/0 to 100/);
    expect(() => parseThreshold(["--min"], {})).toThrow(/0 to 100/); // a flag with no value is not "no threshold"
  });
});

describe("spec:coverage — the real tree", () => {
  const real = computeCoverage();

  it("covers the paths src/ calls, and not every spec path (the generated path map is excluded)", () => {
    const covered = (path: string) => !real.byTag.some((r) => r.uncovered.some((p) => p.path.toLowerCase() === path));
    expect(covered("/class/classes")).toBe(true);
    expect(covered("/sale/checkoutshoppingcart")).toBe(true);
    expect(real.coveredPaths).toBeGreaterThan(30);
    expect(real.coveredPaths).toBeLessThan(real.totalPaths);
  });

  it("exits 0 by default and 1 below the threshold", () => {
    const run = (...args: string[]) =>
      spawnSync("bun", [join(ROOT, "scripts/spec-coverage.ts"), ...args], { cwd: ROOT, encoding: "utf-8", env: { ...process.env, SPEC_COVERAGE_MIN: "" } });
    const ok = run();
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`Summary: ${real.coveredPaths}/${real.totalPaths} spec paths covered`);
    const below = run("--min", "100");
    expect(below.status).toBe(1);
    expect(below.stderr).toContain("below the 100% threshold");
    expect(run("--min", "nope").status).toBe(2);
  }, 30_000);
});
