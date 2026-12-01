#!/usr/bin/env bun
/**
 * `bun run spec:coverage` — report which docs/openapi.json paths src/ names and
 * which it does not, grouped by API tag. Offline: it reads files, never the network.
 *
 * A spec path counts as covered when a string literal under src/ (outside
 * comments and the generated src/api/specPaths.ts) equals it, case-insensitively
 * and ignoring a trailing slash, or fills its `{param}` template. The type
 * checker already holds every client call to a spec path (Gate 13), so a literal
 * is a close proxy for a call; a path built at runtime is not seen.
 *
 * Informational by default (exit 0). `--min <percent>` or SPEC_COVERAGE_MIN sets
 * a floor: the script exits 1 when coverage is below it, 2 on a bad threshold.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { normalisePath, readSpec, SPEC_PATHS_FILE } from './spec-paths.js';

const SRC_DIR = resolve(import.meta.dir, '../src');
const HTTP_VERBS = ['get', 'post', 'put', 'patch', 'delete'] as const;

export interface SpecPath {
  /** Path without the `/public/v{version}` prefix, original case. */
  path: string;
  tag: string;
  methods: string[];
}

/** Every spec path, keyed by normalisePath. */
export function loadSpecPaths(spec: any = readSpec()): Map<string, SpecPath> {
  const out = new Map<string, SpecPath>();
  for (const [raw, item] of Object.entries<any>(spec.paths ?? {})) {
    const methods = HTTP_VERBS.filter((m) => item?.[m]);
    if (methods.length === 0) continue;
    const tag = methods.map((m) => item[m].tags?.[0]).find(Boolean) ?? 'Untagged';
    out.set(normalisePath(raw), { path: raw.replace(/^\/public\/v\{version\}/i, ''), tag, methods: [...methods] });
  }
  return out;
}

/** The spec key a path matches: exact, or against a `{param}` template. Null if the spec has no such path. */
export function matchSpecPath(specPaths: Map<string, SpecPath>, path: string): string | null {
  const key = normalisePath(path);
  if (specPaths.has(key)) return key;
  for (const candidate of specPaths.keys()) {
    if (!candidate.includes('{')) continue;
    const pattern = candidate.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+');
    if (new RegExp(`^${pattern}$`).test(key)) return candidate;
  }
  return null;
}

/** Every quoted literal starting with '/' (no interpolation) in `source`, skipping full-line and JSDoc comment lines. */
export function pathLiterals(source: string): string[] {
  const code = source
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join('\n');
  return [...code.matchAll(/(['"`])(\/[^'"`\s$]*)\1/g)].map((m) => m[2]);
}

export interface CoverageReport {
  totalPaths: number;
  coveredPaths: number;
  /** coveredPaths / totalPaths × 100, unrounded. */
  percent: number;
  byTag: Array<{ tag: string; total: number; covered: number; uncovered: SpecPath[] }>;
}

export function buildCoverage(specPaths: Map<string, SpecPath>, literals: string[]): CoverageReport {
  const covered = new Set(literals.map((l) => matchSpecPath(specPaths, l)).filter((k): k is string => k !== null));
  const tags = new Map<string, { tag: string; total: number; covered: number; uncovered: SpecPath[] }>();
  for (const [key, sp] of specPaths) {
    const row = tags.get(sp.tag) ?? tags.set(sp.tag, { tag: sp.tag, total: 0, covered: 0, uncovered: [] }).get(sp.tag)!;
    row.total++;
    if (covered.has(key)) row.covered++;
    else row.uncovered.push(sp);
  }
  for (const row of tags.values()) row.uncovered.sort((a, b) => a.path.localeCompare(b.path));
  const totalPaths = specPaths.size;
  return {
    totalPaths,
    coveredPaths: covered.size,
    percent: totalPaths === 0 ? 0 : (covered.size / totalPaths) * 100,
    byTag: [...tags.values()].sort((a, b) => a.tag.localeCompare(b.tag)),
  };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') && full !== SPEC_PATHS_FILE ? [full] : [];
  });
}

/** The real report: literals across src/, against docs/openapi.json. */
export function computeCoverage(): CoverageReport {
  const literals = sourceFiles(SRC_DIR).flatMap((file) => pathLiterals(readFileSync(file, 'utf-8')));
  return buildCoverage(loadSpecPaths(), literals);
}

/**
 * The minimum covered percentage: `--min <n>` / `--min=<n>`, else SPEC_COVERAGE_MIN, else 0
 * (informational). Throws on a value that is not a number from 0 to 100.
 */
export function parseThreshold(argv: string[], env: Record<string, string | undefined>): number {
  let raw: string | undefined = env.SPEC_COVERAGE_MIN;
  argv.forEach((arg, i) => {
    if (arg === '--min') raw = argv[i + 1] ?? '(missing)';
    else if (arg.startsWith('--min=')) raw = arg.slice('--min='.length);
  });
  if (raw === undefined || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`spec:coverage: threshold must be a number from 0 to 100, got "${raw}"`);
  return n;
}

export function formatReport(report: CoverageReport, threshold: number): string {
  const pct = (covered: number, total: number) => (total === 0 ? '0.0' : ((covered / total) * 100).toFixed(1));
  const out: string[] = ['OpenAPI coverage: docs/openapi.json paths named in src/', '', 'Uncovered paths by tag:'];
  for (const row of report.byTag) {
    out.push(`  ${row.tag} (${row.covered}/${row.total} covered)`);
    for (const sp of row.uncovered) out.push(`    ${sp.methods.map((m) => m.toUpperCase()).join(',').padEnd(10)} ${sp.path}`);
  }
  out.push(
    '',
    `Summary: ${report.coveredPaths}/${report.totalPaths} spec paths covered (${pct(report.coveredPaths, report.totalPaths)}%), threshold ${threshold}%`
  );
  return out.join('\n');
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
