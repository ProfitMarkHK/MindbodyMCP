import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import {
  MACOS_MAX_COMMAND_LENGTH,
  SAT_ENV_VAR,
  SERVICE_NAME,
  defaultRunner,
  defaultSatContext,
  doctor,
  installSat,
  main,
  profileConfig,
  readSat,
  storeCommandFor,
  vaultListHasOnly,
  type CommandResult,
  type CommandSpec,
  type SatContext,
} from "../scripts/op-sat.js";

const SAT = "ops_fake";
const STORED: CommandResult = { exitCode: 0, stdout: "", stderr: "" };
const logs: string[] = [];
let logSpy: ReturnType<typeof spyOn> | undefined;
let errorSpy: ReturnType<typeof spyOn> | undefined;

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

function recordingRunner(results: CommandResult[] = []) {
  const calls: CommandSpec[] = [];
  return {
    calls,
    run(spec: CommandSpec): CommandResult {
      calls.push(spec);
      return results.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

function context(overrides: Partial<SatContext> = {}): SatContext {
  return {
    ...defaultSatContext(),
    platform: "darwin",
    home: "/fake/home",
    localAppData: "/fake/appdata",
    readStdin: async () => SAT,
    ...overrides,
  };
}

describe("profileConfig", () => {
  it("maps both profiles to their account, vault, ref file and entry", () => {
    expect(profileConfig("prod", "/home/tester")).toEqual({
      profile: "prod",
      account: "mindbody-prod",
      vault: "MindbodyMCP Prod",
      refFile: join("/home/tester", ".config", "mindbody", "prod.env"),
      entry: "src/index.ts",
      label: "MindbodyMCP prod 1Password SAT",
    });
    const sandbox = profileConfig("sandbox", "/home/tester");
    expect(sandbox.account).toBe("mindbody-sandbox");
    expect(sandbox.vault).toBe("MindbodyMCP Sandbox");
    expect(sandbox.refFile).toBe(join("/home/tester", ".config", "mindbody", "sandbox.env"));
    expect(sandbox.entry).toBe("scripts/dev-sandbox.ts");
  });

  it("refuses an unknown profile", () => {
    expect(() => profileConfig("staging" as "prod")).toThrow(/Unknown 1Password profile/);
  });

});

describe("storeCommandFor", () => {
  it("uses Keychain commands with the SAT never in argv on macOS", () => {
    const read = storeCommandFor("read", "prod", context());
    expect(read).toEqual({
      command: "security",
      args: ["find-generic-password", "-a", "mindbody-prod", "-s", SERVICE_NAME, "-w"],
    });
    const install = storeCommandFor("install", "sandbox", context(), { input: SAT });
    expect(install).toEqual({
      command: "security",
      args: ["-i"],
      input:
        `delete-generic-password -a "mindbody-sandbox" -s "${SERVICE_NAME}"\n` +
        `add-generic-password -a "mindbody-sandbox" -s "${SERVICE_NAME}" -l "MindbodyMCP sandbox 1Password SAT" -w "${SAT}"\n`,
    });
  });

  it("escapes quotes and backslashes in the macOS install command", () => {
    const install = storeCommandFor("install", "prod", context(), { input: '{"a":"b\\c"}' });
    expect(install.input).toEndWith(' -w "{\\"a\\":\\"b\\\\c\\"}"\n');
  });

  it("refuses a macOS secret that security -i would split or truncate, without echoing it", () => {
    const attempt = (input: string) => () => storeCommandFor("install", "prod", context(), { input });
    expect(attempt("ops_one\nops_two")).toThrow(/^The macOS Keychain installer accepts only single-line printable ASCII secrets; nothing was stored$/);
    expect(attempt("ops_\u00e9")).toThrow(/printable ASCII/);
    expect(attempt("A".repeat(MACOS_MAX_COMMAND_LENGTH))).toThrow(/^The secret is too long for the macOS Keychain installer, which would truncate it; nothing was stored$/);
    expect(attempt("A".repeat(3800))).not.toThrow();
  });

  it("uses DPAPI on Windows with the path in env and the SAT on stdin", () => {
    const read = storeCommandFor("read", "sandbox", context({ platform: "win32" }));
    expect(read.command).toBe("powershell.exe");
    expect(read.env?.MB_OP_SAT_PATH).toBe(join("/fake/appdata", "mindbody-op-sat", "sandbox.bin"));
    expect(read.args.join(" ")).toContain("ProtectedData");
    const install = storeCommandFor("install", "prod", context({ platform: "win32" }), { input: SAT });
    expect(install.input).toBe(SAT);
    expect(install.args.join(" ")).not.toContain(SAT);
    expect(install.args.join(" ")).toContain("CurrentUser");
    expect(() => storeCommandFor("read", "prod", context({ platform: "win32", localAppData: "" }))).toThrow(
      /LOCALAPPDATA/
    );
  });

  it("uses secret-tool on Linux with the token on stdin for install", () => {
    const read = storeCommandFor("read", "prod", context({ platform: "linux" }));
    expect(read).toEqual({
      command: "secret-tool",
      args: ["lookup", "service", "mindbody-op-sat", "account", "prod"],
    });
    const install = storeCommandFor("install", "sandbox", context({ platform: "linux" }), { input: SAT });
    expect(install.args).toEqual([
      "store",
      "--label",
      "MindbodyMCP sandbox 1Password SAT",
      "service",
      "mindbody-op-sat",
      "account",
      "sandbox",
    ]);
    expect(install.input).toBe(SAT);
    expect(install.args.join(" ")).not.toContain(SAT);
  });

});

describe("readSat and installSat", () => {
  it("reads from the injected runner", async () => {
    const runner = recordingRunner([{ exitCode: 0, stdout: `${SAT}\n`, stderr: "" }]);
    expect(await readSat("prod", context({ runner }))).toBe(SAT);
    expect(runner.calls[0].args).toContain("mindbody-prod");
  });

  it("fails closed on a failed store read without echoing output", async () => {
    const failed = recordingRunner([{ exitCode: 1, stdout: SAT, stderr: "store-diagnostic" }]);
    const error = await readSat("prod", context({ runner: failed })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Unable to read.*SAT/);
    expect((error as Error).message).not.toContain(SAT);
    expect((error as Error).message).not.toContain("store-diagnostic");
  });

  it("pipes the SAT to install, never places it in argv, and reads it back", async () => {
    const runner = recordingRunner([STORED, { exitCode: 0, stdout: SAT, stderr: "" }]);
    await installSat("prod", context({
      runner,
      platform: "win32",
      localAppData: "/fake/appdata",
      readStdin: async () => `${SAT}\r\n`,
    }));
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0].command).toBe("powershell.exe");
    expect(runner.calls[0].input).toBe(SAT);
    expect(runner.calls[0].args.join(" ")).not.toContain(SAT);
  });

  it("refuses an empty SAT before touching the store, so the working one survives", async () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      for (const input of ["", "\r\n", "  \n"]) {
        const runner = recordingRunner();
        await expect(installSat("prod", context({ runner, platform, readStdin: async () => input }))).rejects.toThrow(
          /^No 1Password service account token \(SAT\) was entered for prod; nothing was stored$/
        );
        expect(runner.calls).toHaveLength(0);
      }
    }
  });

  it("stores long macOS SATs without truncating them (regression: security -w prompt capped at 128 chars)", async () => {
    const longSat = `ops_${"A".repeat(860)}`;
    const runner = recordingRunner([STORED, { exitCode: 0, stdout: `${longSat}\n`, stderr: "" }]);
    await installSat("sandbox", context({ runner, readStdin: async () => `${longSat}\n` }));
    expect(runner.calls[0].command).toBe("security");
    expect(runner.calls[0].args).toEqual(["-i"]);
    expect(runner.calls[0].input).toEndWith(` -w "${longSat}"\n`);
  });

  it("fails the install when the store refuses or returns a different token, without echoing either", async () => {
    const refused = recordingRunner([{ exitCode: 1, stdout: "", stderr: `unknown command "${SAT}"` }]);
    await expect(installSat("prod", context({ runner: refused }))).rejects.toThrow(/^Unable to store the 1Password service account token \(SAT\) for prod in the OS store$/);
    expect(refused.calls).toHaveLength(1);
    const truncated = recordingRunner([STORED, { exitCode: 0, stdout: "ops_f", stderr: "" }]);
    await expect(installSat("prod", context({ runner: truncated }))).rejects.toThrow(/^The 1Password service account token \(SAT\) for prod did not read back as entered; install it again$/);
  });

});

describe("defaultRunner", () => {
  it("writes input on stdin and captures piped output asynchronously", async () => {
    const script =
      'process.stdin.setEncoding("utf8");let s="";process.stdin.on("data",(d)=>{s+=d});process.stdin.on("end",()=>{process.stdout.write(s.toUpperCase());process.stderr.write("done")})';
    const result = await defaultRunner.run({ command: process.execPath, args: ["-e", script], input: "hello\n" });
    expect(result).toEqual({ exitCode: 0, stdout: "HELLO\n", stderr: "done" });
  });

  it("unsets inherited variables whose value is undefined and passes the rest", async () => {
    const script =
      'process.stdout.write(JSON.stringify({GONE: process.env.MB_RUNNER_GONE ?? null, KEPT: process.env.MB_RUNNER_KEPT ?? null}))';
    process.env.MB_RUNNER_GONE = "inherited";
    try {
      const result = await defaultRunner.run({
        command: process.execPath,
        args: ["-e", script],
        env: { MB_RUNNER_GONE: undefined, MB_RUNNER_KEPT: "yes" },
      });
      expect(JSON.parse(result.stdout)).toEqual({ GONE: null, KEPT: "yes" });
    } finally {
      delete process.env.MB_RUNNER_GONE;
    }
  });

  it("propagates the child exit code with inherited stdio", async () => {
    const result = await defaultRunner.run({ command: process.execPath, args: ["-e", "process.exit(7)"], stdio: "inherit" });
    expect(result.exitCode).toBe(7);
  });

  it("tolerates a child that exits without reading all of stdin", async () => {
    const result = await defaultRunner.run({
      command: process.execPath,
      args: ["-e", "process.exit(1)"],
      input: "x".repeat(100_000),
    });
    expect(result.exitCode).toBe(1);
  });
});

describe("doctor and CLI", () => {
  it("reports statuses only and checks the exact vault", async () => {
    const runner = recordingRunner([
      { exitCode: 0, stdout: `${SAT}\n`, stderr: "" },
      { exitCode: 0, stdout: "signed in as SERVICE_ACCOUNT", stderr: "" },
      { exitCode: 0, stdout: '[{"name":"MindbodyMCP Prod"}]', stderr: "" },
    ]);
    captureLogs();
    const status = await doctor("prod", context({ runner }));
    expect(status).toEqual({ satReadable: true, serviceAccount: true, expectedVault: true });
    expect(logs).toEqual(["sat_readable=true", "op_whoami_service_account=true", "op_vault_exact=true"]);
    expect(logs.join("\n")).not.toContain(SAT);
    expect(runner.calls[1]).toEqual({
      command: "op",
      args: ["whoami"],
      env: { [SAT_ENV_VAR]: SAT },
    });
    expect(runner.calls[2].args).toEqual(["vault", "list", "--format=json"]);
  });

  it("fails closed when the SAT is missing and prints no value", async () => {
    const runner = recordingRunner([{ exitCode: 1, stdout: SAT, stderr: "" }]);
    captureLogs();
    const status = await doctor("sandbox", context({ runner }));
    expect(status).toEqual({ satReadable: false, serviceAccount: false, expectedVault: false });
    expect(logs).toEqual(["sat_readable=false", "op_whoami_service_account=false", "op_vault_exact=false"]);
    expect(runner.calls).toHaveLength(1);
  });

  it("validates vault output strictly", () => {
    expect(vaultListHasOnly('[{"name":"MindbodyMCP Prod"}]', "MindbodyMCP Prod")).toBe(true);
    expect(vaultListHasOnly('[{"name":"Other"}]', "MindbodyMCP Prod")).toBe(false);
    expect(vaultListHasOnly('[{"name":"MindbodyMCP Prod"},{"name":"Other"}]', "MindbodyMCP Prod")).toBe(false);
    expect(vaultListHasOnly("not json", "MindbodyMCP Prod")).toBe(false);
  });

  it("rejects bad CLI arguments and returns 0 for a valid install", async () => {
    const runner = recordingRunner([STORED, { exitCode: 0, stdout: SAT, stderr: "" }]);
    captureLogs();
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const ctx = context({ runner, platform: "win32" });
    expect(await main([], ctx)).toBe(2);
    expect(await main(["read", "staging"], ctx)).toBe(2);
    expect(await main(["install", "prod"], ctx)).toBe(0);
    expect(runner.calls).toHaveLength(2);
  });
});
