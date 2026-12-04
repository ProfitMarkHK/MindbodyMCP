/**
 * Offline tests for scripts/worktree-setup.sh. Each test builds a throwaway main checkout
 * and a linked worktree in a temp directory, and runs the script with --no-install so no
 * dependencies are fetched. HOME is a temp directory, so the developer's global git
 * ignore file does not change the result.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SETUP = join(REPO_ROOT, "scripts", "worktree-setup.sh");
const decoder = new TextDecoder();

interface Repos {
  base: string;
  main: string;
  wt: string;
}

function git(cwd: string, home: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${decoder.decode(result.stderr)}`);
  }
}

function withRepos(ignoreRules: string, run: (repos: Repos) => void): void {
  const base = mkdtempSync(join(tmpdir(), "worktree-setup-"));
  const home = join(base, "home");
  const main = join(base, "main");
  const wt = join(base, "wt");
  mkdirSync(home);
  mkdirSync(main);
  try {
    git(main, home, "init", "-q", "-b", "main");
    writeFileSync(join(main, ".gitignore"), ignoreRules);
    writeFileSync(join(main, "README.md"), "fixture\n");
    git(main, home, "add", ".gitignore", "README.md");
    git(main, home, "commit", "-q", "-m", "init");
    git(main, home, "worktree", "add", "-q", "-b", "feature", wt);
    run({ base, main, wt });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function runSetup(cwd: string, args: string[] = ["--no-install"]) {
  const result = Bun.spawnSync(["bash", SETUP, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: decoder.decode(result.stdout),
    stderr: decoder.decode(result.stderr),
  };
}

const IGNORE_ALL = ".env.op-refs*\n.claude/settings.local.json\n";

describe("worktree-setup", () => {
  it("copies the ignored local files from the main checkout", () => {
    withRepos(IGNORE_ALL, ({ main, wt }) => {
      writeFileSync(join(main, ".env.op-refs"), "MINDBODY_API_KEY=op://v/i/f\n");
      writeFileSync(join(main, ".env.op-refs.prod"), "MINDBODY_API_KEY=op://v/p/f\n");
      mkdirSync(join(main, ".claude"));
      writeFileSync(join(main, ".claude", "settings.local.json"), "{}\n");

      const r = runSetup(wt);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("copied   .env.op-refs\n");
      expect(readFileSync(join(wt, ".env.op-refs"), "utf8")).toBe("MINDBODY_API_KEY=op://v/i/f\n");
      expect(readFileSync(join(wt, ".env.op-refs.prod"), "utf8")).toBe("MINDBODY_API_KEY=op://v/p/f\n");
      expect(readFileSync(join(wt, ".claude", "settings.local.json"), "utf8")).toBe("{}\n");
    });
  });

  it("never overwrites a file the worktree already has", () => {
    withRepos(IGNORE_ALL, ({ main, wt }) => {
      writeFileSync(join(main, ".env.op-refs"), "from main\n");
      writeFileSync(join(wt, ".env.op-refs"), "already here\n");

      const r = runSetup(wt);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("kept     .env.op-refs");
      expect(readFileSync(join(wt, ".env.op-refs"), "utf8")).toBe("already here\n");
    });
  });

  it("refuses to copy a file git does not ignore", () => {
    withRepos(".env.op-refs\n", ({ main, wt }) => {
      writeFileSync(join(main, ".env.op-refs"), "ignored\n");
      writeFileSync(join(main, ".env.op-refs.prod"), "not ignored by this repo\n");

      const r = runSetup(wt);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("refused  .env.op-refs.prod");
      expect(existsSync(join(wt, ".env.op-refs.prod"))).toBe(false);
    });
  });

  it("skips a file the main checkout does not have, and still succeeds", () => {
    withRepos(IGNORE_ALL, ({ wt }) => {
      const r = runSetup(wt);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("skipped  .env.op-refs");
      expect(existsSync(join(wt, ".env.op-refs"))).toBe(false);
    });
  });

  it("does nothing in the main checkout", () => {
    withRepos(IGNORE_ALL, ({ main }) => {
      writeFileSync(join(main, ".env.op-refs"), "x\n");

      const r = runSetup(main);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("nothing to copy");
    });
  });

  it.skipIf(process.platform === "win32")("refuses to install into a path with a backslash, before running bun", () => {
    withRepos(IGNORE_ALL, ({ base, main }) => {
      const odd = join(base, "odd\\wt");
      git(main, join(base, "home"), "worktree", "add", "-q", "-b", "odd", odd);

      const r = runSetup(odd, []);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("path contains a backslash");
      expect(r.stdout).not.toContain("Installing dependencies");
    });
  });

  it("rejects an unknown argument", () => {
    withRepos(IGNORE_ALL, ({ wt }) => {
      const r = runSetup(wt, ["--bogus"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("Unknown argument: --bogus");
    });
  });
});
