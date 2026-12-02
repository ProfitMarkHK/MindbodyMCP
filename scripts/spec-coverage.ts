#!/usr/bin/env bun
/**
 * `bun run spec:coverage`: which docs/openapi.json paths src/ calls, grouped by API tag.
 * Offline. Every call takes a spec path literal (the client's types require it, Gate 13),
 * so a path counts as covered when that literal appears in src/. Informational by default;
 * `--min <percent>` or SPEC_COVERAGE_MIN sets a floor: exit 1 below it, 2 on a bad value.
 */
import { readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { normalisePath } from "./update-spec.js";

const ROOT = resolve(import.meta.dir, "..");
const VERBS = ["get", "post", "put", "patch", "delete"];

export interface SpecPath { path: string; tag: string; methods: string[] }
export interface CoverageReport { totalPaths: number; coveredPaths: number; percent: number; byTag: Array<{ tag: string; total: number; covered: number; uncovered: SpecPath[] }> }

/** Every spec path keyed by normalisePath, with its first tag and its methods. */
export function loadSpecPaths(spec: any = JSON.parse(readFileSync(join(ROOT, "docs/openapi.json"), "utf-8"))): Map<string, SpecPath> {
  const out = new Map<string, SpecPath>();
  for (const [raw, item] of Object.entries<any>(spec.paths ?? {})) {
    const methods = VERBS.filter((m) => item?.[m]);
    if (methods.length) out.set(normalisePath(raw), { path: raw.replace(/^\/public\/v\{version\}/i, ""), tag: methods.map((m) => item[m].tags?.[0]).find(Boolean) ?? "Untagged", methods });
  }
  return out;
}

/** The spec key a literal names, exactly or through a `{param}` segment; null if none. */
export function matchSpecPath(specPaths: Map<string, SpecPath>, literal: string): string | null {
  const key = normalisePath(literal);
  if (specPaths.has(key)) return key;
  return [...specPaths.keys()].find((k) => k.includes("{") && new RegExp(`^${k.replace(/\{[^}]+\}/g, "[^/]+")}$`).test(key)) ?? null;
}

/** Spec keys named by a string literal in the given sources. */
export function coveredKeys(specPaths: Map<string, SpecPath>, sources: string[]): Set<string> {
  const literals = sources.flatMap((text) => [...text.matchAll(/(['"`])(\/[\w/{}$.-]+)\1/g)].map((m) => m[2]));
  return new Set(literals.map((l) => matchSpecPath(specPaths, l.replace(/\$\{[^}]*\}/g, "x"))).filter((k): k is string => k !== null));
}

export function buildCoverage(specPaths: Map<string, SpecPath>, covered: Set<string>): CoverageReport {
  const tags = new Map<string, CoverageReport["byTag"][number]>();
  for (const [key, sp] of specPaths) {
    const row = tags.get(sp.tag) ?? tags.set(sp.tag, { tag: sp.tag, total: 0, covered: 0, uncovered: [] }).get(sp.tag)!;
    row.total++;
    if (covered.has(key)) row.covered++; else row.uncovered.push(sp);
  }
  const coveredPaths = [...covered].filter((k) => specPaths.has(k)).length;
  return { totalPaths: specPaths.size, coveredPaths, percent: specPaths.size ? (coveredPaths / specPaths.size) * 100 : 0, byTag: [...tags.values()].sort((a, b) => a.tag.localeCompare(b.tag)) };
}

/** The real report: literals across src/ (not the generated path list) against docs/openapi.json. */
export function computeCoverage(): CoverageReport {
  const files = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf-8" }).filter((f) => /\.tsx?$/.test(f) && !f.endsWith("specPaths.ts"));
  const specPaths = loadSpecPaths();
  return buildCoverage(specPaths, coveredKeys(specPaths, files.map((f) => readFileSync(join(ROOT, "src", f), "utf-8"))));
}

/** `--min <n>` / `--min=<n>`, else SPEC_COVERAGE_MIN, else 0. Throws unless a number from 0 to 100. */
export function parseThreshold(argv: string[], env: Record<string, string | undefined>): number {
  let raw: string | undefined = env.SPEC_COVERAGE_MIN;
  argv.forEach((arg, i) => {
    if (arg === "--min") raw = argv[i + 1] ?? "(missing)";
    else if (arg.startsWith("--min=")) raw = arg.slice("--min=".length);
  });
  if (raw === undefined || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`spec:coverage: threshold must be a number from 0 to 100, got "${raw}"`);
  return n;
}

export function formatReport(report: CoverageReport, threshold: number): string {
  const out = ["OpenAPI coverage: docs/openapi.json paths called from src/", "", "Uncovered paths by tag:"];
  for (const row of report.byTag) {
    out.push(`  ${row.tag} (${row.covered}/${row.total} covered)`);
    for (const sp of row.uncovered) out.push(`    ${sp.methods.map((m) => m.toUpperCase()).join(",").padEnd(10)} ${sp.path}`);
  }
  out.push("", `Summary: ${report.coveredPaths}/${report.totalPaths} spec paths covered (${report.percent.toFixed(1)}%), threshold ${threshold}%`);
  return out.join("\n");
}

if (import.meta.main) {
  let threshold: number;
  try {
    threshold = parseThreshold(process.argv.slice(2), process.env);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
  const report = computeCoverage();
  console.log(formatReport(report, threshold));
  if (report.percent < threshold) {
    console.error(`spec:coverage: ${report.percent.toFixed(1)}% is below the ${threshold}% threshold`);
    process.exit(1);
  }
}
