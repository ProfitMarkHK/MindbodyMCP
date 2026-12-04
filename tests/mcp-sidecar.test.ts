/**
 * Offline tests for the refs lookup in scripts/mcp-sidecar.sh. Each run stops at the
 * missing-refs check, before any `op` call, with HOME pointed at a temp directory and no
 * MINDBODY_OP_REF_FILE in the environment.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SIDECAR = join(REPO_ROOT, "scripts", "mcp-sidecar.sh");
// Nothing listens here, so the pre-flight health probe fails and the refs check is reached.
const PORT = "47391";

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

const SIDECAR_TIMEOUT_MS = 20_000;

function runSidecar(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bash", SIDECAR, "--port", PORT, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stderr: new TextDecoder().decode(result.stderr) };
}

describe("mcp-sidecar refs lookup", () => {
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
