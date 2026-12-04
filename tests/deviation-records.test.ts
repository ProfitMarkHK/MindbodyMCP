import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEVIATIONS_HEADING = "## Deliberate deviations from the spec";
const RULES_HEADING = "### Rules for a deviation";
const EVIDENCE_ID = /^[DF]-\d+$/;
const TEST_NAMED_FOR_ID = /\b(?:it|test|describe)(?:\.\w+(?:\([^)]*\))?)?\(\s*["'`]([DF]-\d+): /g;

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

function idsNamedByTests(): string[] {
  const ids = testFiles(join(REPO_ROOT, "tests")).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(TEST_NAMED_FOR_ID)].map((match) => match[1])
  );
  return [...new Set(ids)].sort();
}

describe("deliberate deviations from the spec", () => {
  const documented = deviationIdsInApiDoc();
  const tested = idsNamedByTests();

  it("lists at least one deviation in docs/API.md", () => {
    expect(documented.length).toBeGreaterThan(0);
  });

  it("has a test named '<id>: …' for every deviation in docs/API.md", () => {
    expect(documented.filter((id) => !tested.includes(id))).toEqual([]);
  });

  it("names no test after a deviation docs/API.md does not list", () => {
    expect(tested.filter((id) => !documented.includes(id))).toEqual([]);
  });
});
