import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const TEST_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function run(command: string[], cwd: string) {
  const result = Bun.spawnSync(command, { cwd, env: TEST_ENV, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

function git(dir: string, ...args: string[]): void {
  const result = run(["git", ...args], dir);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.output}`);
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "gate-scripts-"));
  made.push(dir);
  mkdirSync(join(dir, "scripts"));
  for (const script of ["check-gates.sh", "secret-scan.sh"]) {
    copyFileSync(join(REPO_ROOT, "scripts", script), join(dir, "scripts", script));
  }
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

describe("Gate 8 staged .env guard", () => {
  const STUB_BUN = "stub-bin/bun";
  const guardLine = (dir: string): string => {
    chmodSync(join(dir, STUB_BUN), 0o755);
    const { output } = run(["bash", "-c", 'PATH="$PWD/stub-bin:$PATH" bash scripts/check-gates.sh'], dir);
    return output.split("\n").find((line) => /^(PASS|FAIL) +Gate 8 +staged \.env guard/.test(line)) ?? output;
  };
  const files = { [STUB_BUN]: "#!/usr/bin/env bash\nexit 0\n", ".env.production": "placeholder\n", "notes.txt": "notes\n" };

  it("allows the commit that untracks or deletes a tracked .env file", () => {
    const untracked = repoWith(files);
    git(untracked, "rm", "-q", "--cached", ".env.production");
    expect(guardLine(untracked)).toStartWith("PASS");

    const deleted = repoWith(files);
    git(deleted, "rm", "-q", ".env.production");
    expect(guardLine(deleted)).toStartWith("PASS");
  });

  it("refuses an .env file that is added, modified or the target of a rename", () => {
    const added = repoWith(files);
    write(added, "deploy/.env.staging", "placeholder\n");
    git(added, "add", "-f", "deploy/.env.staging");
    expect(guardLine(added)).toStartWith("FAIL");

    const modified = repoWith(files);
    write(modified, ".env.production", "changed\n");
    git(modified, "add", "-f", ".env.production");
    expect(guardLine(modified)).toStartWith("FAIL");

    for (const source of ["notes.txt", ".env.production"]) {
      const renamed = repoWith(files);
      git(renamed, "mv", source, ".env.local");
      expect(guardLine(renamed)).toStartWith("FAIL");
    }
  });
});

describe("secret-scan.sh and nested worktrees", () => {
  const KEY = "MINDBODY_API_KEY";
  const CREDENTIAL_SHAPED = `${KEY}="abcdefghijkl"\n`;
  const scan = (dir: string) => run(["bash", "scripts/secret-scan.sh", "."], dir);
  const withNestedWorktree = (files: Record<string, string> = {}): string => {
    const dir = repoWith(files);
    git(dir, "worktree", "add", "-q", "-b", "other", ".claude/worktrees/other");
    write(dir, ".claude/worktrees/other/x.txt", CREDENTIAL_SHAPED);
    return dir;
  };

  it("leaves a nested linked worktree out of the scan and says so", () => {
    const result = scan(withNestedWorktree());
    expect(result.output).toContain("Nested linked worktrees inside . are separate checkouts");
    expect(result.output).toContain("/.claude/worktrees/other\n");
    expect(result.code).toBe(0);
  });

  it("still finds a match in the checkout around a nested worktree", () => {
    const dir = withNestedWorktree();
    write(dir, "deploy/y.txt", CREDENTIAL_SHAPED);
    const result = scan(dir);
    expect(result.code).toBe(1);
    expect(result.output).toContain("./deploy/y.txt");
    expect(result.output).not.toContain("x.txt");
  });

  it("scans a directory that only shares a nested worktree's name", () => {
    const result = scan(withNestedWorktree({ "deploy/other/y.txt": CREDENTIAL_SHAPED }));
    expect(result.code).toBe(1);
    expect(result.output).toContain("./deploy/other/y.txt");
  });

  it("scans a nested clone, which is not a linked worktree", () => {
    const dir = repoWith({});
    git(dir, "clone", "-q", ".", "clone");
    write(dir, "clone/x.txt", CREDENTIAL_SHAPED);
    const result = scan(dir);
    expect(result.code).toBe(1);
    expect(result.output).toContain("./clone/x.txt");
  });
});
