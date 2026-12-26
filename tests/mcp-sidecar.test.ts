import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      const r = runSidecar(home, ["--profile", "prod"], { MINDBODY_OP_REF_FILE: override });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`Missing refs file: ${override}`);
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
