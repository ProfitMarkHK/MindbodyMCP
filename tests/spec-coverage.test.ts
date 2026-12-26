import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "child_process";
import { join, resolve } from "path";
import { buildCoverage, computeCoverage, coveredKeys, formatReport, loadSpecPaths, matchSpecPath, parseThreshold } from "../scripts/spec-coverage.js";

setDefaultTimeout(30_000);

const ROOT = resolve(import.meta.dir, "..");
const specPaths = loadSpecPaths();

describe("spec:coverage — literal match", () => {
  const sources = [
    "await fetchAllPages(client, '/class/classes', {}, 'Classes');\nawait client.get(\"/site/sites\");",
    "await client.post(`/class/addclienttoclass`, body); const k = '/not/a/spec/path'; routes.get('/x');",
    "await client.get(`/pickaspot/v1/class/${id}`);",
  ];
  const report = buildCoverage(specPaths, coveredKeys(specPaths, sources));

  it("counts a spec path covered when a literal names it, including through a `{param}` segment", () => {
    expect([...coveredKeys(specPaths, sources)].sort()).toEqual(["/class/addclienttoclass", "/class/classes", "/pickaspot/v1/class/{classid}", "/site/sites"]);
    expect(report.coveredPaths).toBe(4);
    expect(report.totalPaths).toBe(specPaths.size);
  });

  it("groups uncovered paths by tag, and the tag totals add up to the spec", () => {
    const klass = report.byTag.find((r) => r.tag === "Class")!;
    expect(klass.uncovered.map((p) => p.path)).not.toContain("/class/classes");
    expect(klass.uncovered.map((p) => p.path)).toContain("/class/classvisits");
    expect(report.byTag.reduce((n, r) => n + r.total, 0)).toBe(report.totalPaths);
    expect(report.byTag.reduce((n, r) => n + r.covered, 0)).toBe(report.coveredPaths);
  });

  it("matches case-insensitively and rejects paths the spec lacks", () => {
    expect(matchSpecPath(specPaths, "/Class/Classes/")).toBe("/class/classes");
    expect(matchSpecPath(specPaths, "/pickaspot/v1/class/123/extra")).toBeNull();
    expect(matchSpecPath(specPaths, "/class/nosuchpath")).toBeNull();
  });

  it("prints the tag groups and a covered-vs-total summary", () => {
    const text = formatReport(report, 25);
    expect(text).toContain("Uncovered paths by tag:");
    expect(text).toMatch(/^ {2}Class \(2\/\d+ covered\)$/m);
    expect(text).toContain(`Summary: 4/${specPaths.size} spec paths covered`);
    expect(text).toContain("threshold 25%");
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
    expect(() => parseThreshold(["--min"], {}), "a flag with no value is not \"no threshold\"").toThrow(/0 to 100/);
  });
});

describe("spec:coverage — the real tree (checked for shape, not exact numbers, so a new endpoint never breaks it)", () => {
  const real = computeCoverage();

  it("finds the paths src/ calls, and not the generated path list", () => {
    expect(real.coveredPaths).toBeGreaterThan(30);
    expect(real.coveredPaths, "specPaths.ts would cover them all").toBeLessThan(real.totalPaths / 2);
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
