import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

setDefaultTimeout(30_000);

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SIDECAR = join(REPO_ROOT, "scripts", "mcp-sidecar.sh");
const UNLISTENED_PORT = "47391";

function withHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "sidecar-home-"));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function homeAsBashSeesIt(home: string): string {
  const result = Bun.spawnSync(["bash", "-c", 'printf %s "$HOME"'], {
    env: { PATH: process.env.PATH ?? "", HOME: home },
    stdout: "pipe",
  });
  return new TextDecoder().decode(result.stdout);
}

const SIDECAR_TIMEOUT_MS = 60_000;

function runSidecar(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bash", SIDECAR, "--port", UNLISTENED_PORT, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stderr: new TextDecoder().decode(result.stderr) };
}

describe("mcp-sidecar refs lookup (the health probe on an unlistened port fails, so each run stops at the refs check, before any op call)", () => {
  it("reads ~/.config/mindbody/sandbox.env by default", () => {
    withHome((home) => {
      const r = runSidecar(home, []);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`Missing refs file: ${homeAsBashSeesIt(home)}/.config/mindbody/sandbox.env`);
    });
  }, SIDECAR_TIMEOUT_MS);

  it("reads ~/.config/mindbody/prod.env for --profile prod", () => {
    withHome((home) => {
      const r = runSidecar(home, ["--profile", "prod"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`Missing refs file: ${homeAsBashSeesIt(home)}/.config/mindbody/prod.env`);
    });
  }, SIDECAR_TIMEOUT_MS);

  it("honours MINDBODY_OP_REF_FILE for either profile", () => {
    withHome((home) => {
      const override = join(home, "elsewhere", "refs.env");
      for (const profile of ["sandbox", "prod"]) {
        const r = runSidecar(home, ["--profile", profile], { MINDBODY_OP_REF_FILE: override });
        expect(r.code, profile).toBe(1);
        expect(r.stderr, profile).toContain(`Missing refs file: ${override}`);
      }
    });
  }, SIDECAR_TIMEOUT_MS);
});

describe("mcp-sidecar port validation", () => {
  it("refuses a port that is not digits only, since 1@host would point the health URL at another host", () => {
    withHome((home) => {
      const r = runSidecar(home, ["--port", "1@example.com"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("Invalid --port '1@example.com' (expected a number)");
    });
  }, SIDECAR_TIMEOUT_MS);
});

function writeCommand(bin: string, name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function runSidecarWithOnlyTheseCommands(home: string, bin: string, args: string[]) {
  const replacePathThenRunScript = 'PATH="$(cd "$1" && pwd)"; shift; . "$0"';
  const result = Bun.spawnSync(
    ["bash", "-c", replacePathThenRunScript, SIDECAR.replaceAll("\\", "/"), bin.replaceAll("\\", "/"), "--port", UNLISTENED_PORT, ...args],
    { env: { PATH: process.env.PATH ?? "", HOME: home, MINDBODY_OP_REF_FILE: join(home, "refs.env") }, stdout: "pipe", stderr: "pipe" }
  );
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function linkSystemCommands(bin: string, names: string[]): void {
  const located = Bun.spawnSync(["bash", "-c", 'command -v "$@"', "_", ...names], { env: { PATH: process.env.PATH ?? "" }, stdout: "pipe" });
  const paths = located.stdout.toString().trim().split("\n");
  expect(paths).toHaveLength(names.length);
  names.forEach((name, i) => writeCommand(bin, name, `exec "${paths[i]}" "$@"`));
}

describe("mcp-sidecar --background without curl", () => {
  it("refuses before it starts a server whose health it could never see", () => {
    withHome((home) => {
      const bin = join(home, "bin");
      mkdirSync(bin);
      writeFileSync(join(home, "refs.env"), "");
      linkSystemCommands(bin, ["dirname", "mkdir", "cat", "sleep", "tail", "rm", "nohup"]);
      writeCommand(bin, "op", "exit 0");
      writeCommand(bin, "bun", ': > "$HOME/server-started"');

      const refused = runSidecarWithOnlyTheseCommands(home, bin, ["--background"]);
      expect(refused.stderr).toContain("--background needs an HTTP client on PATH for its health check");
      expect(refused.code).toBe(1);
      expect(existsSync(join(home, "server-started"))).toBe(false);

      const foreground = runSidecarWithOnlyTheseCommands(home, bin, []);
      expect(foreground.stderr).toBe("");
      expect(foreground.code).toBe(0);
      expect(existsSync(join(home, "server-started"))).toBe(true);
    });
  }, SIDECAR_TIMEOUT_MS);
});

describe("mcp-sidecar process check with a ps that cuts lines to the terminal width, as on macOS", () => {
  it("recognises its own sidecar by asking ps for the full command line", () => {
    withHome((home) => {
      const bin = join(home, "bin");
      mkdirSync(bin);
      linkSystemCommands(bin, ["dirname", "mkdir", "cat"]);
      writeCommand(bin, "curl", "exit 0");
      writeCommand(bin, "lsof", "echo 4242");
      writeCommand(
        bin,
        "ps",
        `line="/opt/homebrew/Cellar/bun/1.4.0/bin/bun run scripts/dev-sandbox.ts --transport http --port ${UNLISTENED_PORT} --host 127.0.0.1"
case " $* " in *" -ww "*) printf '%s\\n' "$line" ;; *) printf '%.79s\\n' "$line" ;; esac`
      );
      const r = runSidecarWithOnlyTheseCommands(home, bin, []);
      expect(r.stderr).toBe("");
      expect(r.stdout).toContain("Already running and healthy.");
      expect(r.code).toBe(0);
    });
  }, SIDECAR_TIMEOUT_MS);
});

const POWERSHELL_SIDECAR = join(REPO_ROOT, "scripts", "mcp-sidecar.ps1");
const FAKE_BUN = join(REPO_ROOT, "tests", "support", "fake-sidecar-bun.ts");
const CALL_LIMIT_MS = 60_000;

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const answersHealth = (port: number): Promise<boolean> =>
  fetch(`http://127.0.0.1:${port}/health`).then((reply) => reply.ok, () => false);

describe.skipIf(process.platform !== "win32")("mcp-sidecar.ps1 -Profile", () => {
  it("passes the launcher its lower-case profile name whatever case was typed", async () => {
    const home = mkdtempSync(join(tmpdir(), "sidecar-profile-"));
    try {
      const refs = join(home, "refs.env");
      const argsSeenByBun = join(home, "bun-args.txt");
      writeFileSync(refs, "");
      writeFileSync(join(home, "op.cmd"), "@exit /b 0\r\n");
      writeFileSync(join(home, "bun.cmd"), `@echo %* > "${argsSeenByBun}"\r\n`);
      const inheritedPath = Object.entries(process.env).find(([name]) => name.toLowerCase() === "path")?.[1] ?? "";
      const env: Record<string, string | undefined> = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path")
      );
      Object.assign(env, { PATH: `${home}${delimiter}${inheritedPath}`, LOCALAPPDATA: home, MINDBODY_OP_REF_FILE: refs });
      const port = String(await freeLoopbackPort());
      const result = Bun.spawnSync(["pwsh", "-NoProfile", "-File", POWERSHELL_SIDECAR, "-Profile", "SandBox", "-Port", port], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: CALL_LIMIT_MS,
      });
      expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
      expect(readFileSync(argsSeenByBun, "utf8")).toContain(`mcp-launch.ts sandbox --transport http --port ${port}`);
      expect(`${result.stdout}`).toContain(`-Profile sandbox -Port ${port} -Stop`);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, CALL_LIMIT_MS);
});

describe.skipIf(process.platform !== "win32")("mcp-sidecar.ps1 -Background", () => {
  it("returns to a caller that pipes its output while the server keeps running, and -Stop ends that server", async () => {
    const home = mkdtempSync(join(tmpdir(), "sidecar home-"));
    const bin = join(home, "bin");
    const refs = join(home, "refs.env");
    mkdirSync(bin);
    writeFileSync(refs, "");
    writeFileSync(join(bin, "op.cmd"), "@exit /b 0\r\n");
    writeFileSync(join(bin, "bun.cmd"), `@"${process.execPath}" "${FAKE_BUN}" %*\r\n`);
    const port = await freeLoopbackPort();
    const inheritedPath = Object.entries(process.env).find(([name]) => name.toLowerCase() === "path")?.[1] ?? "";
    const env: Record<string, string | undefined> = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path")
    );
    env.PATH = `${bin}${delimiter}${inheritedPath}`;
    env.LOCALAPPDATA = home;
    env.MINDBODY_OP_REF_FILE = refs;
    const sidecar = (action: string) => {
      const startedAt = performance.now();
      const result = Bun.spawnSync(
        ["pwsh", "-NoProfile", "-File", POWERSHELL_SIDECAR, "-Port", String(port), action],
        { env, stdout: "pipe", stderr: "pipe", timeout: CALL_LIMIT_MS }
      );
      return { code: result.exitCode, output: `${result.stdout}${result.stderr}`, tookMs: performance.now() - startedAt };
    };

    try {
      const started = sidecar("-Background");
      expect(started.output).toContain("Sidecar is up.");
      expect(started.code).toBe(0);
      expect(started.tookMs, "the caller's pipe closed before the time limit").toBeLessThan(CALL_LIMIT_MS);
      expect(await answersHealth(port)).toBe(true);
      expect(readFileSync(join(home, "mindbody-mcp", "sidecar-sandbox.err.log"), "utf8")).toContain(`listening on ${port}`);
    } finally {
      const stopped = sidecar("-Stop");
      expect(stopped.output).toContain("Stopped sidecar");
      expect(await answersHealth(port)).toBe(false);
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 3 * CALL_LIMIT_MS);
});
