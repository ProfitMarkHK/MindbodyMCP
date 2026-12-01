#!/usr/bin/env bun
/**
 * Generates src/api/specPaths.ts from docs/openapi.json: every GET path, flagged
 * paginated or not, and every POST path. `IMindbodyClient` and `fetchAllPages`
 * take the derived types, so the type checker enforces Gate 13.
 *
 * `bun run spec:paths` regenerates the file offline; `bun run spec:update` does
 * it after a spec change. The Gate 13 freshness test compares the committed file
 * with `renderSpecPaths`. Importing this module has no side effects.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const SPEC_FILE = resolve(import.meta.dir, '../docs/openapi.json');
export const SPEC_PATHS_FILE = resolve(import.meta.dir, '../src/api/specPaths.ts');

// getCourses names its paging parameters differently from every other endpoint.
const LIMIT_PARAMS = new Set(['request.limit', 'getcoursesrequest.limit']);
const OFFSET_PARAMS = new Set(['request.offset', 'getcoursesrequest.offset']);

/** No `/public/v{version}` prefix, no trailing slash, lowercase. */
export function normalisePath(path: string): string {
  return path.replace(/^\/public\/v\{version\}/i, '').replace(/\/+$/, '').toLowerCase();
}

/** The spec paginates a GET when it takes both a limit and an offset parameter. */
function isPaginated(operation: { parameters?: { name: string }[] }): boolean {
  const names = (operation.parameters ?? []).map((p) => String(p.name).toLowerCase());
  return names.some((n) => LIMIT_PARAMS.has(n)) && names.some((n) => OFFSET_PARAMS.has(n));
}

export function readSpec(): any {
  return JSON.parse(readFileSync(SPEC_FILE, 'utf-8'));
}

/** The text of src/api/specPaths.ts for `spec`. */
export function renderSpecPaths(spec: any): string {
  const gets = new Map<string, boolean>();
  const posts = new Set<string>();
  for (const [raw, item] of Object.entries<any>(spec.paths ?? {})) {
    const path = normalisePath(raw);
    if (item?.get) {
      if (gets.has(path)) throw new Error(`spec-paths: two GET paths normalise to ${path}`);
      gets.set(path, isPaginated(item.get));
    }
    if (item?.post) posts.add(path);
  }
  const getLines = [...gets.keys()].sort().map((path) => `  '${path}': ${gets.get(path)},`);
  const postLines = [...posts].sort().map((path) => `  '${path}',`);
  return `// GENERATED from docs/openapi.json by scripts/spec-paths.ts (bun run spec:paths). Do not edit.

/** Every GET path in the spec; \`true\` when the spec paginates it (limit and offset parameters). */
export const GET_PATHS = {
${getLines.join('\n')}
} as const;

/** Every POST path in the spec. */
export const POST_PATHS = [
${postLines.join('\n')}
] as const;

type GetPaths = typeof GET_PATHS;
/** A GET the spec paginates: read it through \`fetchAllPages\`. */
export type PagedGetPath = { [P in keyof GetPaths]: GetPaths[P] extends true ? P : never }[keyof GetPaths];
/** A GET the spec does not paginate. */
export type SingleGetPath = Exclude<keyof GetPaths, PagedGetPath>;
export type PostPath = (typeof POST_PATHS)[number];
`;
}

export function writeSpecPaths(spec: any = readSpec()): void {
  writeFileSync(SPEC_PATHS_FILE, renderSpecPaths(spec));
}

if (import.meta.main) {
  writeSpecPaths();
  console.log(`Wrote ${SPEC_PATHS_FILE}`);
}
