import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultSatContext,
  SAT_ENV_VAR,
  type CommandResult,
  type CommandSpec,
  type Runner,
} from "../scripts/op-sat.js";
import { REF_FILE_ENV } from "../scripts/mcp-launch.js";
import {
  legacyCredentialPaths,
  main,
  missingNames,
  parseArgs,
  usageText,
  type LiveE2EContext,
} from "../scripts/live-e2e.js";

setDefaultTimeout(30_000);

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SAT = "ops_fake";

const FAKE = {
  ["MINDBODY_TEST_API_KEY"]: "sandbox-api-key",
  ["MINDBODY_TEST_SOURCE_NAME"]: "sandbox-source",
  ["MINDBODY_TEST_SOURCE_PASSWORD"]: "sandbox-password",
};
const REFS_WITH_SITE_AND_URL_EXTRAS = [
  "MINDBODY_API_KEY=op://vault/item/api",
  "MINDBODY_SOURCE_NAME=op://vault/item/source",
  "MINDBODY_SOURCE_PASSWORD=op://vault/item/password",
  "MINDBODY_SITE_ID=op://vault/item/site",
  "MINDBODY_API_URL=op://vault/item/url",
].join("\n");
const RESOLVED = [
  "MINDBODY_API_KEY=sandbox-key",
  "MINDBODY_SOURCE_NAME=sandbox-name",
  "MINDBODY_SOURCE_PASSWORD=sandbox-password",
].join("\n");
const TWO_RESOLVED = [
  "MINDBODY_SOURCE_NAME=sandbox-name",
  "MINDBODY_SOURCE_PASSWORD=sandbox-password",
].join("\n");

function readInjectTemplateBeforeLauncherDeletesIt(spec: CommandSpec): string {
  const inFilePath = spec.args[2];
  return readFileSync(inFilePath, "utf8");
}

function recordingRunner(results: CommandResult[] = []) {
  const calls: CommandSpec[] = [];
  const templates: string[] = [];
  return {
    calls,
    templates,
    run(spec: CommandSpec): CommandResult {
      calls.push(spec);
      if (spec.command === "op") templates.push(readInjectTemplateBeforeLauncherDeletesIt(spec));
      return results.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

interface TestContext extends LiveE2EContext {
  notes: string[];
  warns: string[];
}

function makeContext(
  home: string,
  env: NodeJS.ProcessEnv,
  runner: Runner,
  overrides: Partial<LiveE2EContext> = {}
): TestContext {
  const notes: string[] = [];
  const warns: string[] = [];
  return {
    ...defaultSatContext(),
    env,
    runner,
    home,
    platform: "darwin",
    fileExists: existsSync,
    readFile: (path) => readFileSync(path, "utf8"),
    stdinIsTTY: false,
    promptSecret: async () => {
      throw new Error("unexpected prompt");
    },
    note: (message) => notes.push(message),
    warn: (message) => warns.push(message),
    notes,
    warns,
    ...overrides,
  } as TestContext;
}

function writeSandboxRefs(home: string, text = REFS_WITH_SITE_AND_URL_EXTRAS): void {
  const dir = join(home, ".config", "mindbody");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sandbox.env"), text);
}

describe("no secrets at rest (AC2)", () => {
  it("the wrapper source contains no file-writing API", () => {
    const source = readFileSync(join(REPO_ROOT, "scripts", "live-e2e.ts"), "utf8");
    expect(source).not.toMatch(/\b(writeFile|writeFileSync|appendFile|createWriteStream|Bun\.write)\b/);
  });
});

describe("argument parsing and help", () => {
  it("rejects --save and --no-load with exit 2 before touching files or commands", async () => {
    for (const flag of ["--save", "--no-load"]) {
      const runner = recordingRunner();
      const ctx = makeContext("/home/tester", { ...FAKE }, runner, {
        fileExists: () => {
          throw new Error("file access during argument rejection");
        },
      });
      expect(await main([flag], ctx)).toBe(2);
      expect(runner.calls).toHaveLength(0);
      expect(ctx.warns.join("\n")).toContain("--save and --no-load are gone.");
    }
  });

  it("refuses --save even when --help comes first or second", async () => {
    for (const argv of [["--help", "--save"], ["--save", "--help"]]) {
      const ctx = makeContext("/home/tester", {}, recordingRunner());
      expect(await main(argv, ctx)).toBe(2);
      expect(ctx.notes.join("\n")).not.toContain("Usage:");
    }
  });

  it("does not echo an unrecognised argument back to the terminal", async () => {
    const runner = recordingRunner();
    const ctx = makeContext("/home/tester", { ...FAKE }, runner);
    const attackerControlled = "a-value-that-must-not-be-echoed";
    expect(await main([attackerControlled], ctx)).toBe(2);
    expect(ctx.warns.join("\n")).not.toContain(attackerControlled);
    expect(runner.calls).toHaveLength(0);
  });

  it("treats -h and --help as a no-op that prints shell-script usage", async () => {
    const runner = recordingRunner();
    const ctx = makeContext("/home/tester", {}, runner);
    expect(parseArgs(["--help"])).toBe(true);
    expect(parseArgs(["-h"])).toBe(true);
    expect(await main(["--help"], ctx)).toBe(0);
    expect(ctx.notes.join("\n")).toContain("Usage: scripts/live-e2e.sh");
    expect(ctx.notes.join("\n")).toContain("No saved credential file is read or written");
    expect(usageText()).toContain("MINDBODY_TEST_SOURCE_PASSWORD");
    expect(runner.calls).toHaveLength(0);
  });

  const itWhereBashIsOnPath = process.platform === "win32" ? it.skip : it;
  itWhereBashIsOnPath("the shell entry point itself exits 2 for --save (AC1)", () => {
    const result = spawnSync("bash", ["scripts/live-e2e.sh", "--save"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(`${result.stdout}${result.stderr}`).toContain("--save and --no-load are gone.");
  });
});

describe("skip and site guards", () => {
  it("SKIP_LIVE_E2E skips without reading the OS store, refs file or terminal", async () => {
    for (const value of ["1", "TRUE", " yes ", "on"]) {
      const env = envWithSkip(value);
      const legacy = new Set(legacyCredentialPaths(env, "/home/tester"));
      const runner = recordingRunner();
      const ctx = makeContext("/home/tester", env, runner, {
        fileExists: (path) => {
          if (legacy.has(path)) return false;
          throw new Error("non-legacy file access during a skip");
        },
        readFile: () => {
          throw new Error("file read during a skip");
        },
      });
      expect(await main([], ctx)).toBe(0);
      expect(ctx.notes.join("\n")).toContain("SKIP_LIVE_E2E is set");
      expect(runner.calls).toHaveLength(0);
    }
  });

  it("warns about a stale saved file even on SKIP_LIVE_E2E", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-skip-legacy-"));
    try {
      const legacy = join(home, ".config", "mindbody-live-e2e.env");
      mkdirSync(dirname(legacy), { recursive: true });
      writeFileSync(legacy, "MINDBODY_TEST_API_KEY=never-read\n");
      const reads: string[] = [];
      const runner = recordingRunner();
      const ctx = makeContext(home, envWithSkip("1"), runner, {
        readFile: (path) => {
          reads.push(path);
          return readFileSync(path, "utf8");
        },
      });
      expect(await main([], ctx)).toBe(0);
      expect(ctx.warns.join("\n")).toContain("should be deleted");
      expect(ctx.notes.join("\n")).toContain("SKIP_LIVE_E2E is set");
      expect(reads).toEqual([]);
      expect(runner.calls).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a non-truthy SKIP_LIVE_E2E does not skip", async () => {
    const runner = recordingRunner([{ exitCode: 0, stdout: "", stderr: "" }]);
    const ctx = makeContext("/home/tester", { ...FAKE, SKIP_LIVE_E2E: "0" }, runner);
    expect(await main([], ctx)).toBe(0);
    expect(runner.calls.map((spec) => spec.command)).toEqual([process.execPath]);
  });

  it("a non-sandbox site is refused even when SKIP_LIVE_E2E is set", async () => {
    const runner = recordingRunner();
    const ctx = makeContext(
      "/home/tester",
      { ...FAKE, SKIP_LIVE_E2E: "1", MINDBODY_TEST_SITE_ID: "123456" },
      runner
    );
    expect(await main([], ctx)).toBe(2);
    expect(ctx.warns.join("\n")).toContain("MINDBODY_TEST_SITE_ID");
    expect(runner.calls).toHaveLength(0);
  });

  it("accepts a padded -99 site id", async () => {
    const runner = recordingRunner([{ exitCode: 0, stdout: "", stderr: "" }]);
    const ctx = makeContext("/home/tester", { ...FAKE, MINDBODY_TEST_SITE_ID: " -99 " }, runner);
    expect(await main([], ctx)).toBe(0);
    expect(runner.calls).toHaveLength(1);
  });

  function envWithSkip(value: string): NodeJS.ProcessEnv {
    return { ...FAKE, SKIP_LIVE_E2E: value };
  }
});

describe("1Password resolution", () => {
  it("passes sandbox values to the tier under MINDBODY_TEST_* and propagates its exit code", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-home-"));
    try {
      writeSandboxRefs(home);
      writeFileSync(join(home, ".config", "mindbody", "prod.env"), "MINDBODY_API_KEY=op://prod/item/api\n");
      const runner = recordingRunner([
        { exitCode: 0, stdout: `${SAT}\n`, stderr: "" },
        { exitCode: 0, stdout: RESOLVED, stderr: "" },
        { exitCode: 0, stdout: "", stderr: "" },
      ]);
      const ctx = makeContext(
        home,
        {
          PATH: "/usr/bin:/bin",
          [REF_FILE_ENV]: join(home, ".config", "mindbody", "prod.env"),
          ["MINDBODY_API_KEY"]: "ambient-prod-key",
          ["MINDBODY_SITE_ID"]: "123456",
          ["MINDBODY_SOURCE_NAME"]: "ambient-prod-source",
          ["MINDBODY_SOURCE_PASSWORD"]: "ambient-prod-password",
          ["MINDBODY_API_URL"]: "https://example.invalid/live",
        },
        runner,
        {
          readFile: (path) => {
            if (path.includes("prod.env")) throw new Error("prod references file was read");
            return readFileSync(path, "utf8");
          },
        }
      );

      expect(await main([], ctx)).toBe(0);
      expect(runner.calls.map((spec) => spec.command)).toEqual(["security", "op", process.execPath]);
      expect(runner.calls[0].args).toContain("mindbody-sandbox");
      expect(runner.calls[0].args).not.toContain("mindbody-prod");
      expect(runner.calls[1].args).toEqual(["inject", "--in-file", runner.calls[1].args[2]]);
      const onlyTheThreeMissingKeys =
        "MINDBODY_API_KEY={{ op://vault/item/api }}\n" +
        "MINDBODY_SOURCE_NAME={{ op://vault/item/source }}\n" +
        "MINDBODY_SOURCE_PASSWORD={{ op://vault/item/password }}\n";
      expect(runner.templates[0]).toBe(onlyTheThreeMissingKeys);
      expect(runner.calls[1].input).toBeUndefined();
      expect(runner.calls[1].env).toEqual({ [SAT_ENV_VAR]: SAT });

      const child = runner.calls[2];
      expect(child.args).toEqual(["--no-env-file", "test", "./tests/live/mindbody-live.e2e.ts"]);
      expect(child.cwd).toBe(REPO_ROOT);
      expect(child.stdio).toBe("inherit");
      expect(child.env?.MINDBODY_TEST_API_KEY).toBe("sandbox-key");
      expect(child.env?.MINDBODY_TEST_SOURCE_NAME).toBe("sandbox-name");
      expect(child.env?.MINDBODY_TEST_SOURCE_PASSWORD).toBe("sandbox-password");
      expect(child.env?.MINDBODY_TEST_SITE_ID).toBe("-99");
      expect(child.env?.[SAT_ENV_VAR]).toBeUndefined();
      for (const name of [
        "MINDBODY_API_KEY",
        "MINDBODY_SITE_ID",
        "MINDBODY_SOURCE_NAME",
        "MINDBODY_SOURCE_PASSWORD",
        "MINDBODY_API_URL",
      ]) {
        expect(child.env?.[name]).toBeUndefined();
      }
      expect(child.env?.[REF_FILE_ENV]).toBeUndefined();
      expect(ctx.notes.join("\n")).toContain(`Ignoring ${REF_FILE_ENV}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("resolves only the values that are missing from the environment", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-partial-"));
    try {
      writeSandboxRefs(home);
      const runner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: TWO_RESOLVED, stderr: "" },
        { exitCode: 0, stdout: "", stderr: "" },
      ]);
      const ctx = makeContext(home, { ["MINDBODY_TEST_API_KEY"]: "already-set" }, runner);
      expect(await main([], ctx)).toBe(0);
      expect(runner.templates[0]).toBe(
        "MINDBODY_SOURCE_NAME={{ op://vault/item/source }}\n" +
          "MINDBODY_SOURCE_PASSWORD={{ op://vault/item/password }}\n"
      );
      expect(runner.calls[2].env?.MINDBODY_TEST_API_KEY).toBe("already-set");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("propagates a non-zero tier exit code", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-exit-"));
    try {
      writeSandboxRefs(home);
      const runner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: RESOLVED, stderr: "" },
        { exitCode: 7, stdout: "", stderr: "" },
      ]);
      expect(await main([], makeContext(home, {}, runner))).toBe(7);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses values already in the environment without reading the OS store", async () => {
    const runner = recordingRunner([{ exitCode: 0, stdout: "", stderr: "" }]);
    const checked: string[] = [];
    const ctx = makeContext("/home/tester", { ...FAKE }, runner, {
      fileExists: (path) => {
        checked.push(path);
        return false;
      },
    });
    expect(await main([], ctx)).toBe(0);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].command).toBe(process.execPath);
    expect(checked).toEqual([join("/home/tester", ".config", "mindbody-live-e2e.env")]);
  });
});

describe("fail closed", () => {
  it("refuses a site other than -99 before any command runs", async () => {
    const runner = recordingRunner();
    const ctx = makeContext("/home/tester", { ...FAKE, MINDBODY_TEST_SITE_ID: "123456" }, runner);
    expect(await main([], ctx)).toBe(2);
    expect(ctx.warns.join("\n")).toContain("MINDBODY_TEST_SITE_ID");
    expect(runner.calls).toHaveLength(0);
  });

  it("warns about a stale saved file even when the site is refused", async () => {
    const home = "/home/tester";
    const legacy = join(home, ".config", "mindbody-live-e2e.env");
    const runner = recordingRunner();
    const ctx = makeContext(home, { ...FAKE, MINDBODY_TEST_SITE_ID: "123456" }, runner, {
      fileExists: (path) => path === legacy,
      readFile: () => {
        throw new Error("saved file was read");
      },
    });
    expect(await main([], ctx)).toBe(2);
    expect(ctx.warns.join("\n")).toContain("should be deleted");
    expect(runner.calls).toHaveLength(0);
  });

  it("names the missing values when the token and refs are absent and there is no terminal", async () => {
    const runner = recordingRunner([{ exitCode: 1, stdout: "", stderr: "" }]);
    const ctx = makeContext("/home/tester", {}, runner);
    expect(await main([], ctx)).toBe(2);
    const output = ctx.warns.join("\n");
    expect(output).toContain("MINDBODY_TEST_API_KEY, MINDBODY_TEST_SOURCE_NAME, MINDBODY_TEST_SOURCE_PASSWORD");
    expect(output).toContain("service account token (SAT)");
    expect(output).toContain("stdin is not a terminal");
    expect(runner.calls.map((spec) => spec.command)).toEqual(["security"]);
    expect(runner.calls.some((spec) => spec.command === process.execPath)).toBe(false);
  });

  it("names a missing references file and never reads a saved plaintext fallback", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-missing-"));
    try {
      const runner = recordingRunner([{ exitCode: 0, stdout: SAT, stderr: "" }]);
      const ctx = makeContext(home, {}, runner);
      expect(await main([], ctx)).toBe(2);
      const output = ctx.warns.join("\n");
      expect(output).toContain(join(home, ".config", "mindbody", "sandbox.env"));
      expect(output).toContain("Missing MINDBODY_TEST_API_KEY");
      expect(runner.calls.map((spec) => spec.command)).toEqual(["security"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("never reads a legacy file that contains values, even with an empty environment", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-legacy-"));
    try {
      const legacy = join(home, ".config", "mindbody-live-e2e.env");
      mkdirSync(join(home, ".config"), { recursive: true });
      writeFileSync(
        legacy,
        "MINDBODY_TEST_API_KEY=legacy-key-must-not-be-used\nMINDBODY_TEST_SOURCE_NAME=legacy-name-must-not-be-used\n"
      );
      const reads: string[] = [];
      const runner = recordingRunner([{ exitCode: 1, stdout: "", stderr: "" }]);
      const ctx = makeContext(home, {}, runner, {
        readFile: (path) => {
          reads.push(path);
          return readFileSync(path, "utf8");
        },
      });
      expect(await main([], ctx)).toBe(2);
      expect(reads).not.toContain(legacy);
      expect(`${ctx.warns.join("\n")}${ctx.notes.join("\n")}`).not.toContain("legacy-key-must-not-be-used");
      expect(ctx.warns.join("\n")).toContain("should be deleted");
      expect(runner.calls.some((spec) => spec.command === process.execPath)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("warns about every path the old --save mode could write to", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-paths-"));
    try {
      const xdg = join(home, "xdg-config");
      const override = join(home, "saved", "creds.env");
      for (const path of [join(home, ".config", "mindbody-live-e2e.env"), join(xdg, "mindbody-live-e2e.env"), override]) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "MINDBODY_TEST_API_KEY=unused\n");
      }
      const runner = recordingRunner([{ exitCode: 0, stdout: "", stderr: "" }]);
      const ctx = makeContext(home, { ...FAKE, XDG_CONFIG_HOME: xdg, MINDBODY_LIVE_E2E_CREDENTIAL_FILE: join("saved", "creds.env") }, runner);
      expect(await main([], ctx)).toBe(0);
      const output = ctx.warns.join("\n");
      expect(output).toContain(join(home, ".config", "mindbody-live-e2e.env"));
      expect(output).toContain(join(xdg, "mindbody-live-e2e.env"));
      expect(output).toContain(override);
      expect(runner.calls).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a literal value in the refs file without echoing it", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-literal-"));
    try {
      const literal = "literal-value-must-not-print";
      writeSandboxRefs(
        home,
        `MINDBODY_API_KEY=${literal}\nMINDBODY_SOURCE_NAME=op://vault/item/source\nMINDBODY_SOURCE_PASSWORD=op://vault/item/password\n`
      );
      const runner = recordingRunner([{ exitCode: 0, stdout: SAT, stderr: "" }]);
      const ctx = makeContext(home, {}, runner);
      expect(await main([], ctx)).toBe(2);
      const output = ctx.warns.join("\n");
      expect(output).toContain("MINDBODY_API_KEY");
      expect(output).not.toContain(literal);
      expect(runner.calls.map((spec) => spec.command)).toEqual(["security"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects an empty SAT instead of falling back to the signed-in session", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-empty-sat-"));
    try {
      writeSandboxRefs(home);
      const runner = recordingRunner([{ exitCode: 0, stdout: "   \n", stderr: "" }]);
      const ctx = makeContext(home, {}, runner);
      expect(await main([], ctx)).toBe(2);
      expect(ctx.warns.join("\n")).toContain("service account token (SAT) for sandbox is empty");
      expect(runner.calls.map((spec) => spec.command)).toEqual(["security"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a blank 1Password value when stdin is not a terminal", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-blank-op-"));
    try {
      writeSandboxRefs(home);
      const runner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: `MINDBODY_API_KEY=\n${TWO_RESOLVED}\n`, stderr: "" },
      ]);
      const ctx = makeContext(home, {}, runner);
      expect(await main([], ctx)).toBe(2);
      expect(ctx.warns.join("\n")).toContain("1Password returned no value for MINDBODY_API_KEY");
      expect(runner.calls.some((spec) => spec.command === process.execPath)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("prompts on a terminal when 1Password returns a blank value, naming the blank one", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-blank-op-tty-"));
    try {
      writeSandboxRefs(home);
      const runner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: `MINDBODY_API_KEY=\n${TWO_RESOLVED}\n`, stderr: "" },
        { exitCode: 0, stdout: "", stderr: "" },
      ]);
      const ctx = makeContext(home, {}, runner, {
        stdinIsTTY: true,
        promptSecret: async () => "value-from-prompt",
      });
      expect(await main([], ctx)).toBe(0);
      expect(ctx.warns.join("\n")).toContain("1Password returned no value for MINDBODY_API_KEY");
      expect(runner.calls[2].env?.MINDBODY_TEST_API_KEY).toBe("value-from-prompt");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back to the prompt on op failure without printing op's diagnostic", async () => {
    const home = mkdtempSync(join(tmpdir(), "live-e2e-prompt-"));
    const diagnostic = "op-diagnostic-that-must-not-print";
    try {
      writeSandboxRefs(home);
      const runner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 1, stdout: "", stderr: diagnostic },
        { exitCode: 0, stdout: "", stderr: "" },
      ]);
      const prompted: string[] = [];
      const ctx = makeContext(home, {}, runner, {
        stdinIsTTY: true,
        promptSecret: async (query) => {
          prompted.push(query);
          return "value-from-prompt";
        },
      });
      expect(await main([], ctx)).toBe(0);
      expect(prompted).toHaveLength(3);
      expect(`${ctx.warns.join("\n")}${ctx.notes.join("\n")}`).not.toContain(diagnostic);
      expect(runner.calls[2].env?.MINDBODY_TEST_API_KEY).toBe("value-from-prompt");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("prompts with masked input only for values that cannot be resolved", async () => {
    const runner = recordingRunner([
      { exitCode: 1, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const prompted: string[] = [];
    const env = { ["MINDBODY_TEST_API_KEY"]: "key-from-environment" };
    const ctx = makeContext("/home/tester", env, runner, {
      stdinIsTTY: true,
      promptSecret: async (query) => {
        prompted.push(query);
        return query.includes("SOURCE_NAME") ? "name-from-prompt" : "password-from-prompt";
      },
    });
    expect(await main([], ctx)).toBe(0);
    expect(prompted).toEqual(["MINDBODY_TEST_SOURCE_NAME: ", "MINDBODY_TEST_SOURCE_PASSWORD: "]);
    const child = runner.calls[1];
    expect(child.env?.MINDBODY_TEST_API_KEY).toBe("key-from-environment");
    expect(child.env?.MINDBODY_TEST_SOURCE_NAME).toBe("name-from-prompt");
    expect(child.env?.MINDBODY_TEST_SOURCE_PASSWORD).toBe("password-from-prompt");
  });

  it("reports blank prompt input as a refusal and runs no test", async () => {
    const runner = recordingRunner([{ exitCode: 1, stdout: "", stderr: "" }]);
    const ctx = makeContext("/home/tester", {}, runner, {
      stdinIsTTY: true,
      promptSecret: async () => "   ",
    });
    expect(await main([], ctx)).toBe(2);
    expect(ctx.warns.join("\n")).toContain("MINDBODY_TEST_API_KEY cannot be blank");
    expect(runner.calls.map((spec) => spec.command)).toEqual(["security"]);
  });

  it("detects which values are missing without treating whitespace as a value", () => {
    expect(missingNames({ ...FAKE, MINDBODY_TEST_SOURCE_NAME: "  " })).toEqual([
      "MINDBODY_TEST_SOURCE_NAME",
    ]);
    expect(missingNames(FAKE)).toEqual([]);
  });
});
