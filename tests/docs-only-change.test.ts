import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

setDefaultTimeout(30_000);

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const posix = (path: string): string => path.replace(/\\/g, "/");
const MATCHER = posix(join(REPO_ROOT, "scripts", "docs-only-change.sh"));
const CI_SCRIPT = posix(join(REPO_ROOT, "scripts", "ci-code-changed.sh"));
const DOCS_GATES = posix(join(REPO_ROOT, "scripts", "docs-gates.sh"));
const HOOK = posix(join(REPO_ROOT, ".githooks", "pre-commit"));
const decoder = new TextDecoder();

const TEST_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function bashRun(script: string, args: string[], cwd: string, extra: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bash", "-c", script, "bash", ...args], {
    cwd,
    env: { ...TEST_ENV, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: decoder.decode(result.stdout),
    stderr: decoder.decode(result.stderr),
  };
}

function git(dir: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: TEST_ENV });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function withRepo(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "docs-only-change-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), "base\n");
    git(dir, "add", "README.md");
    git(dir, "commit", "-q", "-m", "base");
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function matches(paths: string[]): boolean {
  const result = bashRun('source "$1"; printf "%s\\n" "$DOC_PATHS" | is_docs_only_change', [MATCHER], REPO_ROOT, {
    DOC_PATHS: paths.join("\n"),
  });
  if (result.stderr) throw new Error(result.stderr);
  return result.code === 0;
}

function ciResult(dir: string, base: string) {
  return bashRun('bash "$1"', [CI_SCRIPT], dir, { EVENT: "pull_request", PR_BASE: base });
}

function commitThenRenameCodeToMarkdown(dir: string): string {
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "src", "x.ts"), "export const x = 1;\n".repeat(20));
  git(dir, "add", "src/x.ts");
  git(dir, "commit", "-q", "-m", "code");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "mv", "src/x.ts", "docs/x.md");
  return base;
}

function prepareHookRepo(dir: string): void {
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, ".githooks"));
  writeFileSync(join(dir, "scripts", "docs-only-change.sh"), readFileSync(MATCHER));
  writeFileSync(join(dir, ".githooks", "pre-commit"), readFileSync(HOOK));
  writeFileSync(join(dir, "scripts", "check-gates.sh"), '#!/usr/bin/env bash\necho FULL_GATES_RAN\n');
  writeFileSync(join(dir, "scripts", "docs-gates.sh"), '#!/usr/bin/env bash\necho DOCS_GATES_RAN\nexit "${DOCS_GATES_EXIT:-0}"\n');
}

describe("docs-only-change matcher", () => {
  it("accepts markdown, LICENSE and every allowed image extension", () => {
    expect(matches(["README.md", "docs/guide.md", "LICENSE", "docs/logo.png", "docs/logo.jpg", "docs/logo.jpeg", "docs/logo.gif", "docs/logo.svg", "docs/logo.webp", "docs/favicon.ico", "docs/logo.avif", "docs/my logo.jpg"])).toBe(true);
  });

  it("rejects .json even under docs/, alone and mixed with an image", () => {
    expect(matches(["docs/openapi.json"])).toBe(false);
    expect(matches(["docs/logo.jpg", "docs/openapi.json"])).toBe(false);
  });

  it("rejects code paths and paths that merely live under docs/", () => {
    for (const path of ["src/index.ts", "scripts/ci-code-changed.sh", ".github/workflows/ci.yml", "docs/LICENSE", "LICENSE.txt"]) {
      expect(matches([path])).toBe(false);
    }
  });

  it("rejects an empty or blank path list", () => {
    const noLines = bashRun('source "$1"; is_docs_only_change </dev/null', [MATCHER], REPO_ROOT);
    expect(noLines).toEqual({ code: 1, stdout: "", stderr: "" });
    expect(matches([""])).toBe(false);
    expect(matches(["README.md", ""])).toBe(false);
  });

  it("is sourced by both consumers instead of copied", () => {
    for (const script of [CI_SCRIPT, HOOK]) {
      const text = readFileSync(script, "utf8");
      expect(text).toContain("docs-only-change.sh");
      expect(text).not.toContain("grep -qvE");
    }
  });
});

describe("ci-code-changed.sh end to end", () => {
  it("prints code=false for README.md plus an image", () => {
    withRepo((dir) => {
      const base = git(dir, "rev-parse", "HEAD");
      mkdirSync(join(dir, "docs"));
      writeFileSync(join(dir, "README.md"), "changed\n");
      writeFileSync(join(dir, "docs", "logo.jpg"), "image");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "docs and image");

      const result = ciResult(dir, base);
      expect(result.code).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual(["code=false", "docs=true"]);
    });
  });

  it("prints code=true for docs/openapi.json, alone and mixed with an image", () => {
    withRepo((dir) => {
      const base = git(dir, "rev-parse", "HEAD");
      mkdirSync(join(dir, "docs"));
      writeFileSync(join(dir, "docs", "openapi.json"), "{}\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "gate input");
      expect(ciResult(dir, base).stdout.trim()).toBe("code=true");

      writeFileSync(join(dir, "docs", "logo.jpg"), "image");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "mixed");
      expect(ciResult(dir, base).stdout.trim()).toBe("code=true");
    });
  });

  it("prints code=true when a code file is renamed to a documentation path", () => {
    withRepo((dir) => {
      const base = commitThenRenameCodeToMarkdown(dir);
      git(dir, "commit", "-q", "-m", "rename");
      expect(ciResult(dir, base).stdout.trim()).toBe("code=true");
      const pushed = bashRun('bash "$1"', [CI_SCRIPT], dir, { EVENT: "push", PUSH_BEFORE: base });
      expect(pushed.stdout.trim()).toBe("code=true");
    });
  });

  it("prints code=true when the base is new, unknown or malformed", () => {
    withRepo((dir) => {
      writeFileSync(join(dir, "README.md"), "changed\n");
      for (const base of ["0000000000000000000000000000000000000000", "not-a-sha", ""]) {
        expect(ciResult(dir, base).stdout.trim()).toBe("code=true");
      }
    });
  });
});

describe("ci-code-changed.sh and open pull requests", () => {
  const codeChange = (extra: Record<string, string>): string => {
    let output = "";
    withRepo((dir) => {
      const base = git(dir, "rev-parse", "HEAD");
      writeFileSync(join(dir, "index.ts"), "code\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "code");
      output = bashRun('bash "$1"', [CI_SCRIPT], dir, { PUSH_BEFORE: base, PR_BASE: base, ...extra }).stdout.trim();
    });
    return output;
  };

  it("skips a push run when the branch has an open pull request", () => {
    expect(codeChange({ EVENT: "push", HAS_OPEN_PR: "true" })).toBe("code=false");
  });

  it("runs a push without an open pull request, or whose lookup failed", () => {
    expect(codeChange({ EVENT: "push", HAS_OPEN_PR: "" })).toBe("code=true");
  });

  it("always runs the pull_request event", () => {
    expect(codeChange({ EVENT: "pull_request", HAS_OPEN_PR: "true" })).toBe("code=true");
  });
});

describe("docs-gates.sh", () => {
  const runWithFakeBun = (failingArgument: string) => {
    const bin = mkdtempSync(join(tmpdir(), "docs-gates-bin-"));
    try {
      const fakeBun = join(bin, "bun");
      writeFileSync(fakeBun, '#!/usr/bin/env bash\necho "bun $*"\ncase "$*" in *"$FAILING_ARGUMENT"*) exit 1 ;; esac\n');
      chmodSync(fakeBun, 0o755);
      return bashRun('PATH="$(cd "$2" && pwd):$PATH" bash "$1"', [DOCS_GATES, posix(bin)], REPO_ROOT, {
        FAILING_ARGUMENT: failingArgument,
      });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  };

  it("runs the review gates and the documentation tests, and passes when both pass", () => {
    const result = runWithFakeBun("nothing fails");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("bun scripts/review-gates.ts");
    expect(result.stdout).toContain("tests/deviation-records.test.ts");
  });

  it("fails when either one fails, and still runs the other", () => {
    for (const failing of ["review-gates.ts", "deviation-records.test.ts"]) {
      const result = runWithFakeBun(failing);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("review-gates.ts");
      expect(result.stdout).toContain("deviation-records.test.ts");
    }
  });

  it("names every test file that mentions a Markdown path, except those that only write scratch files", () => {
    const writesOnlyScratchMarkdown = ["docs-only-change.test.ts", "review-gates.test.ts", "worktree-setup.test.ts"];
    const gates = readFileSync(DOCS_GATES, "utf8");
    const mentionsMarkdown = readdirSync(join(REPO_ROOT, "tests"))
      .filter((file) => file.endsWith(".test.ts") && !writesOnlyScratchMarkdown.includes(file))
      .filter((file) => /["'`][\w./-]+\.md["'`]/.test(readFileSync(join(REPO_ROOT, "tests", file), "utf8")));
    expect(mentionsMarkdown).toContain("deviation-records.test.ts");
    expect(mentionsMarkdown.filter((file) => !gates.includes(`tests/${file}`))).toEqual([]);
  });
});

describe("pre-commit end to end", () => {
  it("runs only the documentation gates for README.md plus an image", () => {
    withRepo((dir) => {
      prepareHookRepo(dir);
      mkdirSync(join(dir, "docs"));
      writeFileSync(join(dir, "README.md"), "changed\n");
      writeFileSync(join(dir, "docs", "logo.jpg"), "image");
      git(dir, "add", "README.md", "docs/logo.jpg");

      const result = bashRun('bash "$1"', [posix(join(dir, ".githooks", "pre-commit"))], dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("documentation-only commit");
      expect(result.stdout).toContain("DOCS_GATES_RAN");
      expect(result.stdout).not.toContain("FULL_GATES_RAN");
    });
  });

  it("blocks a documentation-only commit when a documentation gate fails", () => {
    withRepo((dir) => {
      prepareHookRepo(dir);
      writeFileSync(join(dir, "README.md"), "changed\n");
      git(dir, "add", "README.md");
      const result = bashRun('bash "$1"', [posix(join(dir, ".githooks", "pre-commit"))], dir, { DOCS_GATES_EXIT: "1" });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("a gate failed, so nothing was committed");
    });
  });

  it("runs the gates when any staged path is code", () => {
    for (const codePath of ["src/index.ts", "docs/openapi.json", "scripts/ci-code-changed.sh"]) {
      withRepo((dir) => {
        prepareHookRepo(dir);
        mkdirSync(join(dir, "docs"));
        writeFileSync(join(dir, "README.md"), "changed\n");
        writeFileSync(join(dir, "docs", "logo.jpg"), "image");
        mkdirSync(dirname(join(dir, codePath)), { recursive: true });
        writeFileSync(join(dir, codePath), "code\n");
        git(dir, "add", "README.md", "docs/logo.jpg", codePath);

        const result = bashRun('bash "$1"', [posix(join(dir, ".githooks", "pre-commit"))], dir);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("FULL_GATES_RAN");
        expect(result.stdout).not.toContain("documentation-only commit");
      });
    }
  });

  it("runs the gates when a code file is renamed to a documentation path", () => {
    withRepo((dir) => {
      prepareHookRepo(dir);
      commitThenRenameCodeToMarkdown(dir);
      const result = bashRun('bash "$1"', [posix(join(dir, ".githooks", "pre-commit"))], dir);
      expect(result.stdout).toContain("FULL_GATES_RAN");
      expect(result.stdout).not.toContain("documentation-only commit");
    });
  });
});
