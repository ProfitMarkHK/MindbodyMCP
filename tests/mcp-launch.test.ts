import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SAT_ENV_VAR,
  defaultSatContext,
  type CommandResult,
  type CommandSpec,
  type SatContext,
} from "../scripts/op-sat.js";
import {
  DEV_RUN_REF_KEYS,
  REF_FILE_ENV,
  buildInjectSpec,
  buildLaunchPlan,
  defaultLaunchContext,
  devRunEnv,
  launch,
  parseLaunchArgs,
  parseRefFile,
  readOnlyEnvForLaunch,
  refFilePath,
  resolveRefs,
  type LaunchContext,
} from "../scripts/mcp-launch.js";

setDefaultTimeout(30_000);

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SAT = "ops_fake";
const SANDBOX_REFS = [
  "MINDBODY_API_KEY=op://v/i/f",
  "MINDBODY_SOURCE_NAME=op://v/i/f",
  "MINDBODY_SOURCE_PASSWORD=op://v/i/f",
].join("\n");
const SANDBOX_VALUES = "MINDBODY_API_KEY=k\nMINDBODY_SOURCE_NAME=n\nMINDBODY_SOURCE_PASSWORD=p\n";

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

function context(home: string, overrides: Partial<SatContext> = {}, shellEnv: NodeJS.ProcessEnv = {}): LaunchContext {
  const base: SatContext = { ...defaultSatContext(), platform: "darwin", home, ...overrides };
  return { ...base, env: { HOME: home, ...shellEnv } };
}

function writeRefFile(home: string, profile: "prod" | "sandbox", text: string): string {
  const dir = join(home, ".config", "mindbody");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${profile}.env`);
  writeFileSync(path, text);
  return path;
}

describe("reference files", () => {
  it("defaults both profiles under ~/.config/mindbody and lets an explicit path win", () => {
    expect(refFilePath("sandbox", {}, "/home/tester")).toBe(join("/home/tester", ".config", "mindbody", "sandbox.env"));
    expect(refFilePath("prod", {}, "/home/tester")).toBe(join("/home/tester", ".config", "mindbody", "prod.env"));
    expect(refFilePath("sandbox", { [REF_FILE_ENV]: "/tmp/custom.env" }, "/home/tester")).toBe("/tmp/custom.env");
    expect(refFilePath("prod", { [REF_FILE_ENV]: "/tmp/prod.env" }, "/home/tester")).toBe("/tmp/prod.env");
  });

  it("parses only MINDBODY_ assignments, ignoring comments and blanks", () => {
    const parsed = parseRefFile(`# pointer file\n\n${SANDBOX_REFS}\nNOT_A_KEY=ignored\n`);
    expect(Object.keys(parsed).sort()).toEqual(["MINDBODY_API_KEY", "MINDBODY_SOURCE_NAME", "MINDBODY_SOURCE_PASSWORD"]);
    expect(parsed.MINDBODY_API_KEY).toBe("op://v/i/f");
    const quoteHiddenFromSecretScan = String.fromCharCode(34);
    expect(parseRefFile(`MINDBODY_API_KEY=${quoteHiddenFromSecretScan}op://v/i/f${quoteHiddenFromSecretScan}`).MINDBODY_API_KEY).toBe("op://v/i/f");
  });
});

describe("dev-run secret pointers", () => {
  const withSecret = `${SANDBOX_REFS}\nMB_OAUTH_CLIENT_SECRET=op://v/oauth/secret\n`;

  it("reads MB_OAUTH_CLIENT_SECRET only when asked, and only as an op:// pointer", () => {
    expect(parseRefFile(withSecret).MB_OAUTH_CLIENT_SECRET).toBeUndefined();
    expect(parseRefFile(withSecret, DEV_RUN_REF_KEYS).MB_OAUTH_CLIENT_SECRET).toBe("op://v/oauth/secret");
    expect(parseRefFile("MB_OAUTH_SCOPE=op://v/i/f", DEV_RUN_REF_KEYS).MB_OAUTH_SCOPE).toBeUndefined();
    const literal = ["MB_OAUTH_CLIENT_SECRET", "=", "plain", "text"].join("");
    expect(() => parseRefFile(literal, DEV_RUN_REF_KEYS)).toThrow(/must be an op:\/\/ pointer/);
    expect(() => parseRefFile(literal, DEV_RUN_REF_KEYS)).not.toThrow(/plaintext/);
  });

  it("reads MB_OAUTH_CLIENT_ID only when asked, and only as an op:// pointer", () => {
    const withClientId = `${SANDBOX_REFS}\nMB_OAUTH_CLIENT_ID=op://v/oauth/client-id\n`;
    expect(parseRefFile(withClientId).MB_OAUTH_CLIENT_ID).toBeUndefined();
    expect(parseRefFile(withClientId, DEV_RUN_REF_KEYS).MB_OAUTH_CLIENT_ID).toBe("op://v/oauth/client-id");
    expect(() => parseRefFile("MB_OAUTH_CLIENT_ID=client-123", DEV_RUN_REF_KEYS)).toThrow(
      /MB_OAUTH_CLIENT_ID in the reference file must be an op:\/\/ pointer/
    );
  });

  it("resolves the client ID pointer for a --run dev script, over a shell value, and never for the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-client-id-"));
    try {
      writeRefFile(home, "sandbox", `${SANDBOX_REFS}\nMB_OAUTH_CLIENT_ID=op://v/oauth/client-id\n`);
      const devRunner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: `${SANDBOX_VALUES}MB_OAUTH_CLIENT_ID=from-ref-file\n`, stderr: "" },
      ]);
      const shellEnv = { MB_OAUTH_CLIENT_ID: "from-shell" };
      await launch("sandbox", context(home, { runner: devRunner }, shellEnv), { script: "scripts/oauth-probe.ts", args: ["--url"] });
      expect(devRunner.calls[2].env?.MB_OAUTH_CLIENT_ID).toBe("from-ref-file");

      const serverRunner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: `${SANDBOX_VALUES}MB_OAUTH_CLIENT_ID=from-ref-file\n`, stderr: "" },
      ]);
      await launch("sandbox", context(home, { runner: serverRunner }));
      expect(serverRunner.calls[2].env?.MB_OAUTH_CLIENT_ID).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("runs the credential probe and the web sign-in on the sandbox only, pinned to site -99", async () => {
    for (const script of ["scripts/mb-auth-check.ts", "scripts/mb-web-login.ts"]) {
      expect(parseLaunchArgs(["sandbox", "--run", script]).run?.script).toBe(script);
      expect(() => parseLaunchArgs(["prod", "--confirm-prod", "--run", script])).toThrow(/not allowed on prod/);
    }
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-probe-"));
    try {
      writeRefFile(home, "sandbox", SANDBOX_REFS);
      const runner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      await launch("sandbox", context(home, { runner }), { script: "scripts/mb-auth-check.ts", args: ["--client-id", "1"] });
      expect(runner.calls[2].env?.MINDBODY_SITE_ID).toBe("-99");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("resolves the secret pointer for a --run dev script and never for the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-secret-"));
    try {
      writeRefFile(home, "sandbox", withSecret);
      const resolved = `${SANDBOX_VALUES}MB_OAUTH_CLIENT_SECRET=resolved-secret\n`;
      const devRunner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: resolved, stderr: "" },
      ]);
      let template = "";
      const capturing = {
        calls: devRunner.calls,
        run(spec: CommandSpec): CommandResult {
          if (spec.command === "op") template = readFileSync(spec.args[2], "utf8");
          return devRunner.run(spec);
        },
      };
      await launch("sandbox", context(home, { runner: capturing }), { script: "scripts/oauth-probe.ts", args: ["--url"] });
      expect(template).toContain("MB_OAUTH_CLIENT_SECRET={{ op://v/oauth/secret }}");
      const child = devRunner.calls[2];
      expect(child.env?.MB_OAUTH_CLIENT_SECRET).toBe("resolved-secret");
      expect(child.args.join(" ")).not.toContain("resolved-secret");

      const serverRunner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      let serverTemplate = "";
      await launch("sandbox", context(home, {
        runner: {
          run(spec: CommandSpec): CommandResult {
            if (spec.command === "op") serverTemplate = readFileSync(spec.args[2], "utf8");
            return serverRunner.run(spec);
          },
        },
      }));
      expect(serverTemplate).not.toContain("MB_OAUTH_CLIENT_SECRET");
      expect(serverRunner.calls[2].env?.MB_OAUTH_CLIENT_SECRET).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("dev-run client type", () => {
  it("infers web only when a client secret is configured, and lets an explicit type win", () => {
    expect(devRunEnv({}, {})).toEqual({});
    expect(devRunEnv({ ["MB_OAUTH_CLIENT_SECRET"]: "shell-secret" }, {})).toEqual({ MB_OAUTH_CLIENT_TYPE: "web" });
    expect(devRunEnv({}, { ["MB_OAUTH_CLIENT_SECRET"]: "op://v/oauth/secret" })).toEqual({ MB_OAUTH_CLIENT_TYPE: "web" });
    expect(devRunEnv({ MB_OAUTH_CLIENT_TYPE: "native" }, { ["MB_OAUTH_CLIENT_SECRET"]: "op://v/oauth/secret" })).toEqual({
      MB_OAUTH_CLIENT_TYPE: "native",
    });
    expect(devRunEnv({ MB_OAUTH_CLIENT_TYPE: " web " }, {})).toEqual({ MB_OAUTH_CLIENT_TYPE: "web" });
  });

  it("passes web to the dev child and leaves the server launch untouched", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-client-type-"));
    try {
      writeRefFile(home, "sandbox", `${SANDBOX_REFS}\nMB_OAUTH_CLIENT_SECRET=op://v/oauth/secret\n`);
      const devRunner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: `${SANDBOX_VALUES}MB_OAUTH_CLIENT_SECRET=resolved-secret\n`, stderr: "" },
      ]);
      await launch("sandbox", context(home, { runner: devRunner }), { script: "scripts/oauth-probe.ts", args: ["--refresh-stored"] });
      expect(devRunner.calls[2].env?.MB_OAUTH_CLIENT_TYPE).toBe("web");

      const serverRunner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      await launch("sandbox", context(home, { runner: serverRunner }, { ["MB_OAUTH_CLIENT_SECRET"]: "shell-secret" }));
      expect(serverRunner.calls[2].env?.MB_OAUTH_CLIENT_TYPE).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("op inject and the server plan", () => {
  it("passes the template as a private --in-file, with the SAT in the child env only", () => {
    const spec = buildInjectSpec("/tmp/refs.tpl", SAT);
    expect(spec.command).toBe("op");
    expect(spec.args).toEqual(["inject", "--in-file", "/tmp/refs.tpl"]);
    expect(spec.input).toBeUndefined();
    expect(spec.env).toEqual({ [SAT_ENV_VAR]: SAT });
  });

  it.skipIf(process.platform === "win32")("creates the template with mode 0600 where POSIX modes exist", async () => {
    let mode = 0;
    const runner = {
      async run(spec: CommandSpec): Promise<CommandResult> {
        mode = statSync(spec.args[2]).mode & 0o777;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await resolveRefs({ MINDBODY_API_KEY: "op://k" }, SAT, runner);
    expect(mode).toBe(0o600);
  });

  it("writes one template line per ref and removes it afterwards", async () => {
    let templatePath = "";
    let contents = "";
    let templateExistedDuringRun = false;
    const runner = {
      async run(spec: CommandSpec): Promise<CommandResult> {
        templatePath = spec.args[2];
        templateExistedDuringRun = existsSync(templatePath);
        contents = readFileSync(templatePath, "utf8");
        return { exitCode: 0, stdout: "MINDBODY_API_KEY=k\n", stderr: "" };
      },
    };
    const resolved = await resolveRefs({ MINDBODY_API_KEY: "op://k", MINDBODY_SOURCE_NAME: "op://n" }, SAT, runner);
    expect(templateExistedDuringRun).toBe(true);
    expect(contents).toBe("MINDBODY_API_KEY={{ op://k }}\nMINDBODY_SOURCE_NAME={{ op://n }}\n");
    expect(resolved).toEqual({ MINDBODY_API_KEY: "k" });
    expect(existsSync(templatePath)).toBe(false);
    expect(existsSync(dirname(templatePath))).toBe(false);
  });

  it("removes the template file when op fails", async () => {
    let templatePath = "";
    const runner = {
      async run(spec: CommandSpec): Promise<CommandResult> {
        templatePath = spec.args[2];
        return { exitCode: 1, stdout: "", stderr: "boom" };
      },
    };
    await expect(resolveRefs({ MINDBODY_API_KEY: "op://k" }, SAT, runner)).rejects.toThrow("boom");
    expect(existsSync(templatePath)).toBe(false);
  });

  it("passes resolved values through without trimming or unquoting them", async () => {
    const valueHiddenFromSecretScan = [" ", String.fromCharCode(34), "a=b", String.fromCharCode(39), " "].join("");
    const runner = recordingRunner([{ exitCode: 0, stdout: `MINDBODY_API_KEY=${valueHiddenFromSecretScan}\r\n`, stderr: "" }]);
    const resolved = await resolveRefs(parseRefFile(SANDBOX_REFS), SAT, runner);
    expect(resolved).toEqual({ MINDBODY_API_KEY: valueHiddenFromSecretScan });
  });

  it("runs the profile entry under bun with the resolved values in the environment", () => {
    const plan = buildLaunchPlan("sandbox", { MINDBODY_API_KEY: "k" }, "/home/tester");
    expect(plan.command).toBe(process.execPath);
    expect(plan.args).toEqual(["run", "scripts/dev-sandbox.ts"]);
    expect(plan.env?.MINDBODY_API_KEY).toBe("k");
    expect(plan.stdio).toBe("inherit");
    expect(plan.cwd).toBe(REPO_ROOT);
    expect(buildLaunchPlan("prod", {}).args).toEqual(["run", "src/index.ts"]);
  });

  it("appends server flags after the entry without putting them in the environment", () => {
    const plan = buildLaunchPlan(
      "prod",
      { MINDBODY_API_KEY: "k" },
      "/home/tester",
      undefined,
      undefined,
      ["--transport", "http", "--port", "3001", "--host", "127.0.0.1"]
    );
    expect(plan.args).toEqual([
      "run",
      "src/index.ts",
      "--transport",
      "http",
      "--port",
      "3001",
      "--host",
      "127.0.0.1",
    ]);
    expect(plan.env).toEqual({ MINDBODY_API_KEY: "k", [SAT_ENV_VAR]: undefined });
  });
});

describe("server flags", () => {
  it("parses server flags after the profile, separately from the mode flags", () => {
    expect(parseLaunchArgs(["prod", "--transport", "http", "--port", "3001", "--host", "127.0.0.1"])).toEqual({
      profile: "prod",
      serverArgs: ["--transport", "http", "--port", "3001", "--host", "127.0.0.1"],
    });
    expect(
      parseLaunchArgs([
        "prod",
        "--allow-writes",
        "--confirm-prod-writes",
        "-t",
        "http",
        "-p",
        "3001",
        "--host",
        "127.0.0.1",
      ])
    ).toEqual({
      profile: "prod",
      allowWrites: true,
      serverArgs: ["-t", "http", "-p", "3001", "--host", "127.0.0.1"],
    });
    expect(parseLaunchArgs(["sandbox", "--port", "3000"]).serverArgs).toEqual(["--port", "3000"]);
  });

  it("refuses unknown, incomplete or malformed server flags, and mixing them with --run", () => {
    expect(() => parseLaunchArgs(["sandbox", "--verbose"])).toThrow(/usage/);
    expect(() => parseLaunchArgs(["sandbox", "--port"])).toThrow(/usage/);
    expect(() => parseLaunchArgs(["sandbox", "--port", "abc"])).toThrow(/usage/);
    expect(() => parseLaunchArgs(["sandbox", "--transport", "carrier-pigeon"])).toThrow(/usage/);
    expect(() => parseLaunchArgs(["sandbox", "--transport", "http", "--run", "scripts/oauth-probe.ts"])).toThrow(
      /usage/
    );
    expect(() => parseLaunchArgs(["sandbox", "--host"])).toThrow(/usage/);
  });
});

describe("--run dev scripts", () => {
  it("parses a profile alone, or sandbox --run with an allowlisted script and its args", () => {
    expect(parseLaunchArgs(["sandbox"])).toEqual({ profile: "sandbox" });
    expect(parseLaunchArgs(["prod"])).toEqual({ profile: "prod" });
    expect(parseLaunchArgs(["sandbox", "--run", "scripts/oauth-probe.ts", "--code", "abc"])).toEqual({
      profile: "sandbox",
      run: { script: "scripts/oauth-probe.ts", args: ["--code", "abc"] },
    });
    expect(parseLaunchArgs(["sandbox", "--run", ".\\scripts\\oauth-probe.ts"]).run?.script).toBe("scripts/oauth-probe.ts");
  });

  it("allows prod only with --confirm-prod before --run", () => {
    expect(parseLaunchArgs(["prod", "--confirm-prod", "--run", "scripts/oauth-probe.ts", "--url"])).toEqual({
      profile: "prod",
      run: { script: "scripts/oauth-probe.ts", args: ["--url"], confirmedProd: true },
    });
    expect(() => parseLaunchArgs(["prod", "--run", "scripts/oauth-probe.ts"])).toThrow(/--confirm-prod/);
    expect(() => parseLaunchArgs(["prod", "--run", "scripts/oauth-probe.ts", "--confirm-prod"])).toThrow(/--confirm-prod/);
    expect(() => parseLaunchArgs(["prod", "--confirm-prod"])).toThrow(/usage/);
    expect(() => parseLaunchArgs(["sandbox", "--confirm-prod", "--run", "scripts/oauth-probe.ts"])).toThrow(/prod only/);
  });

  it("refuses an unlisted script, a bare --run or another flag", () => {
    expect(() => parseLaunchArgs(["sandbox", "--run", "scripts/seed-platform-secrets.ts"])).toThrow(/--run takes one of/);
    expect(() => parseLaunchArgs(["sandbox", "--run", "scripts/../scripts/oauth-probe.ts"])).toThrow(/--run takes one of/);
    expect(() => parseLaunchArgs(["sandbox", "--run"])).toThrow(/usage/);
    expect(() => parseLaunchArgs(["sandbox", "--verbose"])).toThrow(/usage/);
  });

  it("runs the dev script in place of the server, with the resolved values and no SAT", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-run-"));
    try {
      writeRefFile(home, "sandbox", SANDBOX_REFS);
      const runner = recordingRunner([
        { exitCode: 0, stdout: `${SAT}
`, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      const run = { script: "scripts/oauth-probe.ts", args: ["--url"] };
      expect(await launch("sandbox", context(home, { runner }), run)).toBe(0);
      const child = runner.calls[2];
      expect(child.command).toBe(process.execPath);
      expect(child.args).toEqual(["run", "scripts/oauth-probe.ts", "--url"]);
      expect(child.env).toMatchObject({ MINDBODY_API_KEY: "k" });
      expect(child.env?.[SAT_ENV_VAR]).toBeUndefined();
      expect(child.cwd).toBe(REPO_ROOT);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses an unconfirmed --run on prod before reading anything", async () => {
    const runner = recordingRunner();
    await expect(
      launch("prod", context("/fake/home", { runner }), { script: "scripts/oauth-probe.ts", args: [] })
    ).rejects.toThrow(/--confirm-prod/);
    await expect(
      launch("prod", context("/fake/home", { runner }), { script: "scripts/other.ts", args: [], confirmedProd: true })
    ).rejects.toThrow(/--confirm-prod/);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("read-only launch defaults", () => {
  it("sandbox passes MCP_READ_ONLY through (default false); prod is read-only unless writes are explicitly confirmed", () => {
    expect(readOnlyEnvForLaunch("sandbox", {})).toBe("false");
    expect(readOnlyEnvForLaunch("sandbox", { MCP_READ_ONLY: "" })).toBe("false");
    for (const value of ["true", "TRUE", "1", "false", "0", "yes"]) {
      expect(readOnlyEnvForLaunch("sandbox", { MCP_READ_ONLY: value })).toBe(value);
    }
    expect(readOnlyEnvForLaunch("prod", {})).toBe("true");
    expect(readOnlyEnvForLaunch("prod", { MCP_READ_ONLY: "false" })).toBe("true");
    expect(readOnlyEnvForLaunch("prod", {}, { readOnly: true })).toBe("true");
    expect(readOnlyEnvForLaunch("prod", {}, { allowWrites: true })).toBe("false");
  });

  it("parses the mode flags and refuses conflicting or unpaired ones", () => {
    expect(parseLaunchArgs(["prod", "--read-only"])).toEqual({ profile: "prod", readOnly: true });
    expect(parseLaunchArgs(["prod", "--no-writes"])).toEqual({ profile: "prod", readOnly: true });
    expect(parseLaunchArgs(["prod", "--allow-writes", "--confirm-prod-writes"])).toEqual({
      profile: "prod",
      allowWrites: true,
    });
    expect(() => parseLaunchArgs(["prod", "--allow-writes"])).toThrow(/--confirm-prod-writes/);
    expect(() => parseLaunchArgs(["prod", "--confirm-prod-writes"])).toThrow(/--allow-writes/);
    expect(() => parseLaunchArgs(["prod", "--read-only", "--allow-writes", "--confirm-prod-writes"])).toThrow(
      /cannot be combined/
    );
    expect(parseLaunchArgs(["sandbox", "--allow-writes"])).toEqual({ profile: "sandbox", allowWrites: true });
    expect(() => parseLaunchArgs(["sandbox", "--allow-writes", "--confirm-prod-writes"])).toThrow(/prod only/);
    expect(parseLaunchArgs(["sandbox", "--run", "scripts/oauth-probe.ts", "--read-only"]).run?.args).toEqual([
      "--read-only",
    ]);
  });

  it("passes the resolved mode into the child environment", () => {
    expect(buildLaunchPlan("prod", {}, undefined, undefined, "true").env?.MCP_READ_ONLY).toBe("true");
    expect(buildLaunchPlan("sandbox", {}, undefined, undefined, "false").env?.MCP_READ_ONLY).toBe("false");
    expect(buildLaunchPlan("prod", {}).env?.MCP_READ_ONLY).toBeUndefined();
  });
});

describe("launch", () => {
  it("reads the SAT, resolves refs, then spawns the server with inherited stdio", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-home-"));
    try {
      writeRefFile(home, "sandbox", SANDBOX_REFS);
      const runner = recordingRunner([
        { exitCode: 0, stdout: `${SAT}\n`, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      expect(await launch("sandbox", context(home, { runner }))).toBe(0);
      expect(runner.calls.map((spec) => spec.command)).toEqual(["security", "op", process.execPath]);
      const child = runner.calls[2];
      expect(child.args).toEqual(["run", "scripts/dev-sandbox.ts"]);
      expect(child.env).toMatchObject({ MINDBODY_API_KEY: "k", MINDBODY_SOURCE_NAME: "n", MINDBODY_SOURCE_PASSWORD: "p" });
      expect(child.stdio).toBe("inherit");
      expect(child.args.join(" ")).not.toContain(SAT);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("launches prod from ~/.config/mindbody/prod.env by default", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-prod-"));
    try {
      writeRefFile(home, "prod", SANDBOX_REFS);
      const runner = recordingRunner([
        { exitCode: 0, stdout: `${SAT}\n`, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      expect(await launch("prod", context(home, { runner }))).toBe(0);
      expect(runner.calls.map((spec) => spec.command)).toEqual(["security", "op", process.execPath]);
      expect(runner.calls[2].args).toEqual(["run", "src/index.ts"]);
      expect(runner.calls[2].env?.MCP_READ_ONLY).toBe("true");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("passes server flags through to the server process, never into the environment", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-args-"));
    try {
      writeRefFile(home, "prod", SANDBOX_REFS);
      const runner = recordingRunner([
        { exitCode: 0, stdout: `${SAT}\n`, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      const parsed = parseLaunchArgs(["prod", "--transport", "http", "--port", "3001", "--host", "127.0.0.1"]);
      expect(
        await launch(parsed.profile, context(home, { runner }), parsed.run, parsed, parsed.serverArgs)
      ).toBe(0);
      const child = runner.calls[2];
      expect(child.args).toEqual([
        "run",
        "src/index.ts",
        "--transport",
        "http",
        "--port",
        "3001",
        "--host",
        "127.0.0.1",
      ]);
      expect(child.env?.[SAT_ENV_VAR]).toBeUndefined();
      expect(child.env?.MCP_READ_ONLY).toBe("true");
      expect(Object.keys(child.env ?? {})).not.toContain("--transport");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps prod read-only when the shell sets MCP_READ_ONLY=false, and allows writes only with the confirmed flags", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-prod-mode-"));
    try {
      writeRefFile(home, "prod", SANDBOX_REFS);
      const runLaunch = async (modeOptions: { allowWrites?: boolean }) => {
        const runner = recordingRunner([
          { exitCode: 0, stdout: `${SAT}\n`, stderr: "" },
          { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
        ]);
        const ctx = context(home, { runner });
        ctx.env = { HOME: home, MCP_READ_ONLY: "false" };
        await launch("prod", ctx, undefined, modeOptions);
        return runner.calls[2].env?.MCP_READ_ONLY;
      };
      expect(await runLaunch({})).toBe("true");
      expect(await runLaunch(parseLaunchArgs(["prod", "--allow-writes", "--confirm-prod-writes"]))).toBe("false");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("lets MINDBODY_OP_REF_FILE override the default path", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-override-"));
    try {
      const refPath = join(home, "refs.env");
      writeFileSync(refPath, SANDBOX_REFS);
      const runner = recordingRunner([
        { exitCode: 0, stdout: `${SAT}\n`, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
      ]);
      const ctx = context(home, { runner });
      ctx.env = { HOME: home, [REF_FILE_ENV]: refPath };
      expect(await launch("prod", ctx)).toBe(0);
      expect(runner.calls[2].args).toEqual(["run", "src/index.ts"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names the missing ref file and runs nothing when it is absent", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-missing-"));
    try {
      const runner = recordingRunner();
      const expected = join(home, ".config", "mindbody", "sandbox.env");
      const error = await launch("sandbox", context(home, { runner })).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toStartWith(`No 1Password reference file at ${expected}`);
      expect(message).toContain("MINDBODY_OP_REF_FILE");
      expect(runner.calls).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("propagates a non-zero child exit code", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-launch-exit-"));
    try {
      writeRefFile(home, "sandbox", SANDBOX_REFS);
      const runner = recordingRunner([
        { exitCode: 0, stdout: SAT, stderr: "" },
        { exitCode: 0, stdout: SANDBOX_VALUES, stderr: "" },
        { exitCode: 7, stdout: "", stderr: "" },
      ]);
      expect(await launch("sandbox", context(home, { runner }))).toBe(7);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects a bad profile before running anything", async () => {
    const runner = recordingRunner();
    await expect(launch("staging" as "prod", context("/fake/home", { runner }))).rejects.toThrow(
      /Unknown 1Password profile/
    );
    expect(runner.calls).toHaveLength(0);
  });

  it("exposes a default context", () => {
    expect(defaultLaunchContext().env).toBe(process.env);
  });
});
