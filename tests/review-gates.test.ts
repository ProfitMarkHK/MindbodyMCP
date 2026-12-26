import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  applyBaseline,
  BASELINE_PATH,
  CHECKS,
  evaluatePackaging,
  globToRegExp,
  gitEnv,
  openRepo,
  validateBaseline,
  type Violation,
} from "../scripts/review-gates";

setDefaultTimeout(30_000);

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function git(dir: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

function sandbox(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "review-gates-"));
  made.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  git(dir, ["init", "-q"]);
  return dir;
}

function commitAll(dir: string, message: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message]);
}

const run = (dir: string, id: string): Violation[] => CHECKS[id].run(openRepo(dir)).violations;

const LITERAL = "abcdefghijkl";
const KEY = "MINDBODY_API_KEY";

describe("openRepo", () => {
  test("lists untracked, non-ignored files and never reads an env file", () => {
    const dir = sandbox({ ".gitignore": "dist/\n", "src/a.ts": "export {};\n", "dist/out.js": "x\n", ".env.production": `${KEY}="${LITERAL}"\n` });
    const repo = openRepo(dir);
    expect(repo.files).toEqual([".env.production", ".gitignore", "src/a.ts"]);
    expect(repo.dirSet.has("src")).toBe(true);
    expect(() => repo.read(".env.production")).toThrow(/refusing to read an \.env file/);
  });

  test("fails closed outside a git repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "review-gates-nogit-"));
    made.push(dir);
    expect(() => openRepo(dir)).toThrow(/git ls-files/);
  });
});

describe("G1 removed-name sweep", () => {
  test("fails a doc that names a file deleted from the code", () => {
    const dir = sandbox({ "scripts/old-tool.ts": "export {};\n", "README.md": "Run `scripts/old-tool.ts`.\n" });
    commitAll(dir, "add");
    rmSync(join(dir, "scripts/old-tool.ts"));
    commitAll(dir, "remove");
    const v = run(dir, "G1");
    expect(v).toEqual([expect.objectContaining({ file: "README.md", line: 1, key: "removed-path|scripts/old-tool.ts" })]);
  });

  test("fails a doc that names an env var removed from the code", () => {
    const dir = sandbox({ "src/x.ts": `const v = process.env.MCP_GONE_TEST_NAME;\nexport { v };\n`, "README.md": "Set MCP_GONE_TEST_NAME.\n" });
    commitAll(dir, "add");
    writeFileSync(join(dir, "src/x.ts"), "export const v = 1;\n");
    commitAll(dir, "remove the read");
    expect(run(dir, "G1")).toEqual([expect.objectContaining({ key: "removed-name|MCP_GONE_TEST_NAME" })]);
  });

  test("passes when no doc names a removed thing", () => {
    const dir = sandbox({ "scripts/old-tool.ts": "export {};\n", "README.md": "Nothing removed is named here.\n" });
    commitAll(dir, "add");
    rmSync(join(dir, "scripts/old-tool.ts"));
    commitAll(dir, "remove");
    expect(run(dir, "G1")).toEqual([]);
  });
});

describe("G2 path and link check, exact case", () => {
  test("fails a link whose case differs from the tracked file", () => {
    const dir = sandbox({ "Claude.md": "# x\n", "README.md": "See [notes](CLAUDE.md).\n" });
    expect(run(dir, "G2")).toEqual([expect.objectContaining({ file: "README.md", line: 1, key: "link|README.md|CLAUDE.md" })]);
  });

  test("passes the exact name, and ignores URLs, anchors and fenced examples", () => {
    const dir = sandbox({
      "Claude.md": "# x\n",
      "README.md": "See [notes](Claude.md) and [web](https://example.com/CLAUDE.md) and [top](#top).\n```\n[example](NOPE.md)\n```\n",
    });
    expect(run(dir, "G2")).toEqual([]);
  });

  test("fails a link that leaves the repository", () => {
    const dir = sandbox({ "README.md": "[up](../outside.md)\n" });
    expect(run(dir, "G2")[0].message).toMatch(/leaves the repository/);
  });
});

describe("G3 documented-name sync", () => {
  test("fails a doc name, flag, or script that the code does not have", () => {
    const dir = sandbox({
      "package.json": JSON.stringify({ scripts: { check: "bun x" } }),
      "src/index.ts": "console.log(1);\n",
      "README.md": "Set `GATE_TEST_ONLY_IN_DOCS`.\nRun `bun run src/index.ts --bogus-flag-xyz`.\nRun `bun run no-such-script`.\n",
    });
    const keys = run(dir, "G3").map((v) => v.key).sort();
    expect(keys).toEqual(["doc-flag|--bogus-flag-xyz", "doc-name|GATE_TEST_ONLY_IN_DOCS", "doc-script|no-such-script"]);
  });

  test("fails a server env var that no doc names", () => {
    const dir = sandbox({
      "package.json": JSON.stringify({ scripts: {} }),
      "src/x.ts": "export const v = process.env.MCP_UNDOCUMENTED_TEST;\n",
      "README.md": "Nothing here.\n",
    });
    expect(run(dir, "G3")).toEqual([expect.objectContaining({ file: "src/x.ts", key: "code-doc|MCP_UNDOCUMENTED_TEST" })]);
  });

  test("passes names, flags and scripts that exist, and the npm node:* wildcard", () => {
    const dir = sandbox({
      "package.json": JSON.stringify({ scripts: { check: "bun x" } }),
      "src/index.ts": "const transport = '--transport';\nexport const v = process.env.MCP_DOCUMENTED_TEST;\n",
      "README.md": "Set `MCP_DOCUMENTED_TEST`. Run `bun run check` or `bun run src/index.ts --transport sse`. Fall back to `npm run node:*`.\n",
    });
    expect(run(dir, "G3")).toEqual([]);
  });

  test("does not take bun's own --cwd flag for a project flag, but still checks a flag after the script", () => {
    const pkg = JSON.stringify({ scripts: {} });
    const clean = sandbox({
      "package.json": pkg,
      "src/index.ts": "export {};\n",
      "README.md": "Run `bun run --cwd E:/MindbodyMCP scripts/dev-sandbox.ts` from any folder.\n",
    });
    expect(run(clean, "G3")).toEqual([]);
    const bogus = sandbox({
      "package.json": pkg,
      "src/index.ts": "export {};\n",
      "README.md": "Run `bun run --cwd E:/MindbodyMCP scripts/dev-sandbox.ts --bogus-flag-xyz`.\n",
    });
    expect(run(bogus, "G3").map((v) => v.key)).toEqual(["doc-flag|--bogus-flag-xyz"]);
  });
});

describe("G12 lint-rule coverage", () => {
  test("is NO-OP with a reason when the repo has no custom lint rules", () => {
    const dir = sandbox({ "package.json": JSON.stringify({ scripts: { lint: "oxlint src" } }) });
    const out = CHECKS.G12.run(openRepo(dir));
    expect(out.noop).toMatch(/no custom lint rules/);
  });

  const CONFIG = JSON.stringify({ plugins: ["import"], ignorePatterns: ["tests/fixtures/lint/**"], rules: { "import/no-cycle": "error" } });
  const CYCLE = "tests/fixtures/lint/import-no-cycle";
  const fixtures: Record<string, string> = {
    [`${CYCLE}/bad/a.ts`]: 'import { b } from "./b";\nexport const a = b + 1;\n',
    [`${CYCLE}/bad/b.ts`]: 'import { a } from "./a";\nexport const b = a + 1;\n',
    [`${CYCLE}/good/a.ts`]: 'import { b } from "./b";\nexport const a = b + 1;\n',
    [`${CYCLE}/good/b.ts`]: "export const b = 2;\n",
  };
  const lintRepo = (files: Record<string, string>) =>
    sandbox({ ".oxlintrc.json": CONFIG, "package.json": JSON.stringify({ scripts: { lint: "oxlint --deny-warnings src tests scripts" } }), ...files });

  test("passes when the bad fixture fails with import/no-cycle and the good fixture passes", () => {
    expect(run(lintRepo(fixtures), "G12")).toEqual([]);
  });

  test("fails, naming the fixture, when the good fixture is missing", () => {
    const noGood = Object.fromEntries(Object.entries(fixtures).filter(([p]) => !p.includes("/good/")));
    expect(run(lintRepo(noGood), "G12")).toEqual([
      expect.objectContaining({ file: `${CYCLE}/good`, key: "fixture-missing|import/no-cycle|good" }),
    ]);
  });

  test("fails when the bad fixture is clean, so the rule does not fire on it", () => {
    const clean = { ...fixtures, [`${CYCLE}/bad/a.ts`]: "export const a = 1;\n", [`${CYCLE}/bad/b.ts`]: "export const b = 3;\n" };
    const v = run(lintRepo(clean), "G12");
    expect(v).toEqual([expect.objectContaining({ file: `${CYCLE}/bad`, key: "fixture-bad|import/no-cycle" })]);
    expect(v[0].message).toMatch(/import\(no-cycle\)/);
  });

  test("fails when the good fixture breaks the rule", () => {
    const cyclic = { ...fixtures, [`${CYCLE}/good/b.ts`]: 'import { a } from "./a";\nexport const b = a + 1;\n' };
    expect(run(lintRepo(cyclic), "G12")).toEqual([expect.objectContaining({ file: `${CYCLE}/good`, key: "fixture-good|import/no-cycle" })]);
  });

  test("allows an override that only relaxes a base rule", () => {
    const config = JSON.stringify({
      plugins: ["import"],
      ignorePatterns: ["tests/fixtures/lint/**"],
      rules: { "import/no-cycle": "error" },
      overrides: [{ files: ["src/api/**"], rules: { "import/no-cycle": "off" } }],
    });
    const dir = sandbox({
      ".oxlintrc.json": config,
      "package.json": JSON.stringify({ scripts: { lint: "oxlint src" } }),
      ...fixtures,
    });
    expect(run(dir, "G12")).toEqual([]);
  });

  test("fails when an override enables a rule that has no fixture", () => {
    const config = JSON.stringify({
      plugins: ["import"],
      ignorePatterns: ["tests/fixtures/lint/**"],
      rules: { "import/no-cycle": "error" },
      overrides: [{ files: ["src/**"], rules: { "no-restricted-globals": "error" } }],
    });
    const dir = sandbox({
      ".oxlintrc.json": config,
      "package.json": JSON.stringify({ scripts: { lint: "oxlint src" } }),
      ...fixtures,
    });
    expect(() => CHECKS.G12.run(openRepo(dir))).toThrow(/overrides enable rules/);
  });
});

describe("G14 ignored-result lint", () => {
  test("fails a shell `|| true`", () => {
    const dir = sandbox({ "scripts/run.sh": "#!/usr/bin/env bash\nrm -f x || true\n" });
    expect(run(dir, "G14")).toEqual([expect.objectContaining({ file: "scripts/run.sh", line: 2 })]);
  });

  test("fails a `|| true` even when a comment explains it, and passes explicit status handling", () => {
    const commented = sandbox({
      "scripts/run.sh": "#!/usr/bin/env bash\n# nothing to remove is fine\nrm -f x || true\nrm -f y || true # same\n",
    });
    expect(run(commented, "G14").map((v) => v.line)).toEqual([3, 4]);
    const handled = sandbox({ "scripts/run.sh": '#!/usr/bin/env bash\nowner="$(lsof -t -i :1)" || owner=""\nif ! rm -f x; then echo failed; fi\n' });
    expect(run(handled, "G14")).toEqual([]);
  });

  test("fails a discarded spawnSync and one whose status is never read", () => {
    const dir = sandbox({
      "scripts/a.ts": 'import { spawnSync } from "node:child_process";\nspawnSync("git", ["status"]);\n',
      "scripts/b.ts": 'import { spawnSync } from "node:child_process";\nconst r = spawnSync("git", ["status"]);\nconsole.log(r.stdout);\n',
    });
    const keys = run(dir, "G14").map((v) => v.key).sort();
    expect(keys).toEqual(["ts-discarded|scripts/a.ts", "ts-unchecked|scripts/b.ts|r"]);
  });

  test("passes a spawnSync whose status is checked", () => {
    const dir = sandbox({
      "scripts/c.ts": 'import { spawnSync } from "node:child_process";\nconst r = spawnSync("git", ["status"]);\nif (r.status !== 0) process.exit(1);\n',
    });
    expect(run(dir, "G14")).toEqual([]);
  });

  test("fails a PowerShell native piped to Out-Null with no LASTEXITCODE check", () => {
    const cmd = "icacls target /grant me | Out-Null";
    const dir = sandbox({ "scripts/op.ts": `export const script = "${cmd}";\n` });
    expect(run(dir, "G14")).toEqual([expect.objectContaining({ key: "ps-discarded|scripts/op.ts" })]);
    const fixed = sandbox({ "scripts/op.ts": `export const script = "${cmd}; if ($LASTEXITCODE -ne 0) { throw 'x' }";\n` });
    expect(run(fixed, "G14")).toEqual([]);
  });

  test("fails a PowerShell native with a quoted argument piped to Out-Null", () => {
    for (const quoted of ['"$($env:USERNAME):(F)"', "'me:(F)'", "`me:(F)`"]) {
      const dir = sandbox({ "scripts/op.ts": `export const script =\n  icacls target /grant:r ${quoted} | Out-Null\n` });
      expect(run(dir, "G14")).toEqual([expect.objectContaining({ line: 2, key: "ps-discarded|scripts/op.ts" })]);
    }
  });

  test("fails a bare promise call in src and passes every consumed form", () => {
    const dir = sandbox({
      "src/a.ts": [
        "async function f(client: C) {",
        "  client.get('/x');",
        "  fetchAllPages(client, '/y');",
        "  await client.get('/ok');",
        "  return client.post('/ok');",
        "  const r = client.get('/ok');",
        "  void client.get('/ok');",
        "  client.get('/ok').catch(report);",
        "  const all = await Promise.all([",
        "    client.get('/ok'),",
        "  ]);",
        "  client.get('/ok')",
        "    .then(report);",
        "  cache.get('k');",
        "}",
        "const r =",
        "  client.get('/ok');",
      ].join("\n"),
    });
    expect(run(dir, "G14").map((v) => v.line)).toEqual([2, 3]);
  });

  test("names the src promise violation and its file", () => {
    const dir = sandbox({ "src/b.ts": "mindbodyClient.post('/x', {});\n" });
    expect(run(dir, "G14")).toEqual([expect.objectContaining({ file: "src/b.ts", line: 1, key: "src-floating|src/b.ts|1" })]);
  });
});

describe("G17 secret-in-docs lint", () => {
  test("fails a command line that gives a secret variable a literal value", () => {
    const dir = sandbox({ "README.md": `\`\`\`bash\ndocker run -e ${KEY}=${LITERAL} img\n\`\`\`\n` });
    expect(run(dir, "G17")).toEqual([expect.objectContaining({ file: "README.md", line: 2, key: `doc-secret|${KEY}` })]);
  });

  test("passes placeholders and op:// references, and never echoes the value", () => {
    const AUTH = "MCP_AUTH_TOKEN";
    const dir = sandbox({
      "README.md": `\`\`\`bash\ndocker run -e ${KEY}=op://vault/item/field img\nexport ${AUTH}=${'"<paste-token-here>"'}\n\`\`\`\nAnd \`${KEY}=your-api-key-here\` is fine.\n`,
    });
    expect(run(dir, "G17")).toEqual([]);
    const bad = sandbox({ "README.md": `\`\`\`bash\n${KEY}=${LITERAL}\n\`\`\`\n` });
    expect(JSON.stringify(run(bad, "G17"))).not.toContain(LITERAL);
  });
});

describe("G21 workspace secret scan", () => {
  test("fails an untracked, non-ignored file with a quoted secret, without printing it", () => {
    const dir = sandbox({ "notes.txt": `${KEY}="${LITERAL}"\n` });
    const v = run(dir, "G21");
    expect(v).toEqual([expect.objectContaining({ file: "notes.txt", line: 1 })]);
    expect(JSON.stringify(v)).not.toContain(LITERAL);
  });

  test("fails an untracked env file by name only, and passes the example template", () => {
    const dir = sandbox({ ".env.production": `${KEY}="${LITERAL}"\n`, ".env.example": "MCP_PORT=3000\n" });
    const v = run(dir, "G21");
    expect(v.map((x) => x.key)).toEqual(["env-file|.env.production"]);
    expect(JSON.stringify(v)).not.toContain(LITERAL);
  });

  test("ignores a gitignored file, and markdown (Gate 8's exclusions)", () => {
    const dir = sandbox({
      ".gitignore": "ignored.txt\n",
      "ignored.txt": `${KEY}="${LITERAL}"\n`,
      "README.md": `${KEY}="${LITERAL}"\n`,
    });
    expect(run(dir, "G21")).toEqual([]);
  });
});

describe("G22 release and packaging smoke", () => {
  const pkg = {
    name: "x",
    bin: { x: "src/index.ts" },
    files: ["src/**/*", "README.md", "dist/**/*", "CLAUDE.md"],
    main: "./dist/index.js",
  };
  const head = (rel: string) => (rel === "src/index.ts" ? "#!/usr/bin/env bun" : "");
  const base = { pkg, packed: ["src/index.ts", "README.md"], workspace: ["src/index.ts", "README.md", "Claude.md"], distFiles: [], head };

  test("fails a files entry that matches no file with exactly that case", () => {
    const out = evaluatePackaging(base);
    expect(out.violations.map((v) => v.key)).toEqual(["files|CLAUDE.md"]);
  });

  test("notes, rather than fails, the dist entries before the build", () => {
    const out = evaluatePackaging(base);
    expect(out.notes.join("\n")).toMatch(/dist\/ is not built yet/);
  });

  test("fails a bin that is not in the pack list, and a TypeScript bin whose shebang is not bun", () => {
    const missing = evaluatePackaging({ ...base, pkg: { ...pkg, files: ["README.md"] }, packed: ["README.md"] });
    expect(missing.violations.map((v) => v.key)).toContain("bin|x");
    const node = evaluatePackaging({ ...base, head: () => "#!/usr/bin/env node" });
    expect(node.violations.map((v) => v.key)).toContain("bin-shebang|src/index.ts");
  });

  test("passes a packed bin with a bun shebang", () => {
    const out = evaluatePackaging({ ...base, pkg: { ...pkg, files: ["src/**/*", "README.md"] } });
    expect(out.violations).toEqual([]);
  });

  test("globToRegExp matches a directory glob, and not a sibling with a similar prefix", () => {
    expect(globToRegExp("src/**/*").test("src/a/b.ts")).toBe(true);
    expect(globToRegExp("src/**/*").test("src2/x.ts")).toBe(false);
  });
});

describe("baseline", () => {
  test("suppresses a listed violation, and reports an entry whose violation is gone as stale", () => {
    const v: Violation[] = [
      { file: "a", line: 1, key: "k1", message: "m" },
      { file: "b", line: 2, key: "k2", message: "m" },
    ];
    const entries = [
      { gate: "G2", key: "k1", finding: "83", reason: "known" },
      { gate: "G2", key: "gone", finding: "1", reason: "fixed since" },
    ];
    const r = applyBaseline("G2", v, entries);
    expect(r.fresh.map((x) => x.key)).toEqual(["k2"]);
    expect(r.baselined).toHaveLength(1);
    expect(r.stale.map((e) => e.key)).toEqual(["gone"]);
  });

  test("suppresses a removed name, a documented name and a documented flag that only the baseline file still spells", () => {
    const dir = sandbox({
      "src/x.ts": "export const v = process.env.MCP_GONE_TEST_NAME;\n",
      "package.json": "{}\n",
      "README.md": "Set `MCP_GONE_TEST_NAME`.\n\n```bash\nbun scripts/x.ts --gone-flag\n```\n",
    });
    commitAll(dir, "add");
    writeFileSync(join(dir, "src/x.ts"), "export const v = 1;\n");
    commitAll(dir, "remove the read");
    const entries = [
      { gate: "G1", key: "removed-name|MCP_GONE_TEST_NAME" },
      { gate: "G3", key: "doc-name|MCP_GONE_TEST_NAME" },
      { gate: "G3", key: "doc-flag|--gone-flag" },
    ].map((entry) => ({ ...entry, finding: "1", reason: "known" }));
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, BASELINE_PATH), JSON.stringify({ entries }));
    for (const gate of ["G1", "G3"]) {
      const r = applyBaseline(gate, run(dir, gate), entries);
      expect(r.fresh).toEqual([]);
      expect(r.stale).toEqual([]);
      expect(r.baselined.map((b) => b.entry.key)).toEqual(entries.filter((e) => e.gate === gate).map((e) => e.key));
    }
  });

  test("rejects a baseline entry with no reason, or for an unknown gate", () => {
    const checked = validateBaseline([
      { gate: "G99", key: "k", finding: "1", reason: "r" },
      { gate: "G2", key: "k", finding: "1", reason: "" },
    ]);
    expect(checked.entries).toEqual([]);
    expect(checked.errors).toHaveLength(2);
  });

  test("the committed baseline is well formed", () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "..", BASELINE_PATH), "utf8")) as { entries: unknown };
    expect(validateBaseline(raw.entries).errors).toEqual([]);
  });
});
