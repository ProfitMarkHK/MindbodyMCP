import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRunner, defaultSatContext, type CommandResult, type CommandSpec } from "../scripts/op-sat.js";
import { REF_FILE_ENV } from "../scripts/mcp-launch.js";
import {
  azureSecretName,
  buildAzureSetCommand,
  buildRailwaySetCommand,
  main,
  profileForEnvironment,
  seed,
  type SeedContext,
} from "../scripts/seed-platform-secrets.js";

const SAT = "ops_fake";
const AZ_READING_A_SHELL_PIPE = ["-c", 'cat | az "$@"', "az"];
const isAzWrite = (spec: CommandSpec): boolean => spec.command === "sh" && spec.args[1] === AZ_READING_A_SHELL_PIPE[1];
const PLATFORM_KEYS = ["MINDBODY_API_KEY", "MINDBODY_SITE_ID", "MINDBODY_SOURCE_NAME", "MINDBODY_SOURCE_PASSWORD"];
const REFS = PLATFORM_KEYS.map((key) => `${key}=op://v/i/f`).join("\n");

const resolvedValue = (key: string): string => `resolved-${key}`;

function injectDistinctValues(templatePath: string): string {
  return readFileSync(templatePath, "utf8").replace(/^(\w+)=\{\{.*\}\}/gm, (_line, key: string) => `${key}=${resolvedValue(key)}`);
}

let logSpy: ReturnType<typeof spyOn> | undefined;
let errorSpy: ReturnType<typeof spyOn> | undefined;
const logs: string[] = [];

afterEach(() => {
  logSpy?.mockRestore();
  logSpy = undefined;
  errorSpy?.mockRestore();
  errorSpy = undefined;
  logs.length = 0;
});

function captureLogs() {
  logs.length = 0;
  logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
}

function recordingRunner(onCall?: (spec: CommandSpec) => void) {
  const calls: CommandSpec[] = [];
  return {
    calls,
    run(spec: CommandSpec): CommandResult {
      calls.push(spec);
      onCall?.(spec);
      if (spec.command === "op") return { exitCode: 0, stdout: injectDistinctValues(spec.args[2]), stderr: "" };
      return { exitCode: 0, stdout: spec.command === "security" ? SAT : "", stderr: "" };
    },
  };
}

function context(home: string, env: NodeJS.ProcessEnv = {}, overrides: Partial<SeedContext> = {}): SeedContext {
  const base = {
    ...defaultSatContext(),
    platform: "darwin" as const,
    home,
    env: { HOME: home, [REF_FILE_ENV]: join(home, "refs.env"), ...env },
  };
  return { ...base, ...overrides };
}

function writeRefs(home: string, text = REFS): string {
  mkdirSync(home, { recursive: true });
  const path = join(home, "refs.env");
  writeFileSync(path, text);
  return path;
}

describe("pure command builders", () => {
  it("builds Railway set commands with the value on stdin", () => {
    const spec = buildRailwaySetCommand("MINDBODY_API_KEY", "service", "prod", SAT);
    expect(spec.command).toBe("railway");
    expect(spec.args).toEqual([
      "variable",
      "set",
      "MINDBODY_API_KEY",
      "--stdin",
      "-s",
      "service",
      "-e",
      "prod",
      "--skip-deploys",
    ]);
    expect(spec.input).toBe(SAT);
    expect(spec.args.join(" ")).not.toContain(SAT);
  });

  it("builds Azure set commands that read the value from stdin, never a value in argv", () => {
    const spec = buildAzureSetCommand("prod-mindbody-api-key", "vault", SAT);
    expect(spec.command).toBe("sh");
    expect(spec.args).toEqual([
      ...AZ_READING_A_SHELL_PIPE,
      "keyvault",
      "secret",
      "set",
      "--vault-name",
      "vault",
      "--name",
      "prod-mindbody-api-key",
      "--file",
      "/dev/stdin",
    ]);
    expect(spec.input).toBe(SAT);
    expect(spec.args.join(" ")).not.toContain(SAT);
    expect(azureSecretName("MINDBODY_API_KEY", "prod")).toBe("prod-mindbody-api-key");
    expect(azureSecretName("MINDBODY_API_KEY", "prod", "custom")).toBe("custom-mindbody-api-key");
  });

  it.skipIf(process.platform === "win32")("gives az a standard input it can open as /dev/stdin, and az's exit code decides", async () => {
    const bin = mkdtempSync(join(tmpdir(), "seed-fake-az-"));
    try {
      const fakeAz = join(bin, "az");
      writeFileSync(fakeAz, '#!/bin/sh\nfor last; do :; done\nprintf "%s|" "$@"\ncat "$last" || exit 1\nexit "${FAKE_AZ_EXIT:-0}"\n');
      chmodSync(fakeAz, 0o755);
      const env = { PATH: `${bin}:${process.env.PATH}` };
      const value = `${SAT} with "quotes" and $(substitution)\n`;
      const spec = buildAzureSetCommand("prod-mindbody-api-key", "vault", value);

      const stored = await defaultRunner.run({ ...spec, env });
      expect(stored).toEqual({
        exitCode: 0,
        stdout: `keyvault|secret|set|--vault-name|vault|--name|prod-mindbody-api-key|--file|/dev/stdin|${value}`,
        stderr: "",
      });
      const refused = await defaultRunner.run({ ...spec, env: { ...env, FAKE_AZ_EXIT: "3" } });
      expect(refused.exitCode).toBe(3);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("maps environment names to profiles", () => {
    expect(profileForEnvironment("prod")).toBe("prod");
    expect(profileForEnvironment("production")).toBe("prod");
    expect(profileForEnvironment("sandbox")).toBe("sandbox");
    expect(() => profileForEnvironment("staging")).toThrow(/Cannot map environment staging/);
  });
});

describe("seed", () => {
  it("seeds Railway with names only and the SAT out of argv", async () => {
    const home = mkdtempSync(join(tmpdir(), "seed-railway-"));
    try {
      writeRefs(home);
      const runner = recordingRunner();
      captureLogs();
      expect(await seed("railway", "prod", context(home, { RAILWAY_SERVICE: "svc" }, { runner }))).toBe(0);
      const writes = runner.calls.filter((spec) => spec.command === "railway");
      expect(writes).toHaveLength(4);
      expect(writes.map((spec) => spec.args[2])).toEqual(PLATFORM_KEYS);
      expect(writes.map((spec) => spec.input)).toEqual(PLATFORM_KEYS.map(resolvedValue));
      expect(writes.every((spec) => !/ops_fake|resolved-/.test(spec.args.join(" ")))).toBe(true);
      expect(logs).toEqual(PLATFORM_KEYS.map((key) => `seeded ${key}`));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("seeds the pinned sandbox site when the sandbox ref file omits it", async () => {
    const home = mkdtempSync(join(tmpdir(), "seed-sandbox-"));
    try {
      writeRefs(home, REFS.split("\n").filter((line) => !line.startsWith("MINDBODY_SITE_ID")).join("\n"));
      const runner = recordingRunner();
      captureLogs();
      expect(await seed("railway", "sandbox", context(home, { RAILWAY_SERVICE: "svc" }, { runner }))).toBe(0);
      const site = runner.calls.find((spec) => spec.command === "railway" && spec.args[2] === "MINDBODY_SITE_ID");
      expect(site?.input).toBe("-99");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("streams Azure values on stdin and never puts a value in argv", async () => {
    const home = mkdtempSync(join(tmpdir(), "seed-azure-"));
    try {
      writeRefs(home);
      const runner = recordingRunner((spec) => {
        if (isAzWrite(spec)) {
          expect(spec.args[spec.args.length - 1]).toBe("/dev/stdin");
          expect(spec.args.join(" ")).not.toMatch(/ops_fake|resolved-/);
        }
      });
      captureLogs();
      expect(await seed("azure", "prod", context(home, { AZURE_KEYVAULT: "vault" }, { runner }))).toBe(0);
      const writes = runner.calls.filter(isAzWrite);
      expect(writes).toHaveLength(4);
      expect(writes[0].args[9]).toBe("prod-mindbody-api-key");
      expect(writes.map((spec) => spec.input)).toEqual(PLATFORM_KEYS.map(resolvedValue));
      expect(logs).toEqual(PLATFORM_KEYS.map((key) => `seeded ${key}`));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses stdin for the value even when an Azure upload fails", async () => {
    const home = mkdtempSync(join(tmpdir(), "seed-azure-fail-"));
    try {
      writeRefs(home);
      const calls: CommandSpec[] = [];
      const runner = {
        run(spec: CommandSpec): CommandResult {
          calls.push(spec);
          if (spec.command === "op") return { exitCode: 0, stdout: injectDistinctValues(spec.args[2]), stderr: "" };
          if (spec.command === "security") return { exitCode: 0, stdout: SAT, stderr: "" };
          return { exitCode: 1, stdout: "", stderr: "upload refused" };
        },
      };
      await expect(seed("azure", "prod", context(home, { AZURE_KEYVAULT: "vault" }, { runner }))).rejects.toThrow(
        /Failed to seed MINDBODY_API_KEY/
      );
      const azCalls = calls.filter(isAzWrite);
      expect(azCalls).toHaveLength(1);
      expect(azCalls[0].args.at(-1)).toBe("/dev/stdin");
      expect(azCalls[0].input).toBe(resolvedValue("MINDBODY_API_KEY"));
      expect(azCalls[0].args.join(" ")).not.toMatch(/ops_fake|resolved-/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names the missing ref file instead of failing with ENOENT", async () => {
    const home = mkdtempSync(join(tmpdir(), "seed-missing-refs-"));
    try {
      const runner = recordingRunner();
      await expect(seed("railway", "prod", context(home, { RAILWAY_SERVICE: "svc" }, { runner }))).rejects.toThrow(
        /No 1Password reference file at .*refs\.env.*MINDBODY_OP_REF_FILE/
      );
      expect(runner.calls).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses Azure seeding on Windows before reading the SAT or resolving values", async () => {
    const home = mkdtempSync(join(tmpdir(), "seed-azure-win-"));
    try {
      writeRefs(home);
      const runner = recordingRunner();
      await expect(
        seed("azure", "prod", context(home, { AZURE_KEYVAULT: "vault" }, { runner, platform: "win32" }))
      ).rejects.toThrow(/unsupported on Windows/);
      expect(runner.calls).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("fails closed on missing configuration", async () => {
    const home = mkdtempSync(join(tmpdir(), "seed-errors-"));
    try {
      const runner = recordingRunner();
      await expect(seed("unknown", "prod", context(home, {}, { runner }))).rejects.toThrow(/Unknown platform/);
      await expect(seed("railway", "prod", context(home, {}, { runner }))).rejects.toThrow(/RAILWAY_SERVICE/);
      await expect(seed("azure", "prod", context(home, {}, { runner }))).rejects.toThrow(/AZURE_KEYVAULT/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects bad CLI arguments", async () => {
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    expect(await main([], context("/fake/home"))).toBe(2);
    expect(await main(["railway"], context("/fake/home"))).toBe(2);
  });
});
