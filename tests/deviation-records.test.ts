import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEVIATIONS_HEADING = "## Deliberate deviations from the spec";
const RULES_HEADING = "### Rules for a deviation";
const EVIDENCE_ID = /^[DF]-\d+$/;
const TEST_NAMED_FOR_ID = /\b(?:it|test|describe)(?:\.\w+(?:\([^)]*\))?)?\(\s*["'`]([DF]-\d+): /g;
const RUNNING_TEST_NAMED_FOR_ID =
  /^[ \t]*(?:it|test|describe)(?:\.(?!(?:skip|todo|failing)\b)\w+(?:\([^)]*\))?)?\(\s*["'`]([DF]-\d+): /gm;
const BLOCK_COMMENT = /^[ \t]*\/\*[\s\S]*?\*\//gm;
const DISABLED_DESCRIBE = /^([ \t]*)describe\.(?:skip|todo)\([\s\S]*?^\1\}\)/gm;

function deviationIdsInApiDoc(): string[] {
  const doc = readFileSync(join(REPO_ROOT, "docs", "API.md"), "utf8");
  const start = doc.indexOf(DEVIATIONS_HEADING);
  const end = doc.indexOf(RULES_HEADING, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const ids = doc
    .slice(start, end)
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => line.split("|").at(-2)?.trim() ?? "");
  expect(ids.every((id) => EVIDENCE_ID.test(id))).toBe(true);
  return [...new Set(ids)].sort();
}

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : testFiles(path);
    return entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function idsIn(source: string): string[] {
  return [...source.matchAll(TEST_NAMED_FOR_ID)].map((match) => match[1]);
}

function idsOfRunningTestsIn(source: string): string[] {
  const live = source.replace(BLOCK_COMMENT, "").replace(DISABLED_DESCRIBE, "");
  return [...live.matchAll(RUNNING_TEST_NAMED_FOR_ID)].map((match) => match[1]);
}

function idsAcrossTests(find: (source: string) => string[]): string[] {
  const ids = testFiles(join(REPO_ROOT, "tests")).flatMap((file) => find(readFileSync(file, "utf8")));
  return [...new Set(ids)].sort();
}

describe("deliberate deviations from the spec", () => {
  const documented = deviationIdsInApiDoc();
  const tested = idsAcrossTests(idsOfRunningTestsIn);
  const named = idsAcrossTests(idsIn);

  it("lists at least one deviation in docs/API.md", () => {
    expect(documented.length).toBeGreaterThan(0);
  });

  it("has a running test named '<id>: …' for every deviation in docs/API.md", () => {
    expect(documented.filter((id) => !tested.includes(id))).toEqual([]);
  });

  it("names no test after a deviation docs/API.md does not list", () => {
    expect(named.filter((id) => !documented.includes(id))).toEqual([]);
  });

  it("counts a test that runs, and not one that is skipped, todo or commented out", () => {
    const id = "D-1";
    const running = [
      `  it("${id}: x", () => {});`,
      `test.each([1])("${id}: x", () => {});`,
      `it.skipIf(onWindows)("${id}: x", () => {});`,
      `describe("${id}: x", () => {});`,
      `describe.skip("other", () => {\n  it("y", () => {});\n});\nit("${id}: x", () => {});`,
    ];
    const disabled = [
      `it.skip("${id}: x", () => {});`,
      `it.todo("${id}: x");`,
      `test.failing("${id}: x", () => {});`,
      `// it("${id}: x", () => {});`,
      `/*\nit("${id}: x", () => {});\n*/`,
      `describe.skip("group", () => {\n  it("${id}: x", () => {});\n});`,
    ];
    for (const source of running) expect(idsOfRunningTestsIn(source), source).toEqual([id]);
    for (const source of disabled) expect(idsOfRunningTestsIn(source), source).toEqual([]);
  });
});
