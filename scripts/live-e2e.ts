#!/usr/bin/env bun
/**
 * Live E2E wrapper: supplies sandbox credentials from 1Password to the live tier.
 *
 * The values come from the same place as `launch:sandbox`: the sandbox service
 * account token in the OS store, and the `op://` references in
 * `~/.config/mindbody/sandbox.env`, resolved with one short-lived `op inject`.
 * They are passed to the test process under `MINDBODY_TEST_*`, never written to a
 * file and never put in a command-line argument. Environment values win, and a
 * masked terminal prompt remains as a fallback when the token or refs are not
 * set up. There is no saved credential file and no way to select the prod
 * profile: the sandbox profile is fixed here. Both this process and the test
 * child run with `--no-env-file`, so a plaintext `.env` cannot supply values.
 *
 * See tests/live/README.md and docs/SECRETS.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  askMasked,
  defaultSatContext,
  profileConfig,
  readSat,
  SAT_ENV_VAR,
  type CommandSpec,
  type SatContext,
} from "./op-sat.js";
import { parseRefFile, REF_FILE_ENV, resolveRefs } from "./mcp-launch.js";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LIVE_TIER_PATH = "./tests/live/mindbody-live.e2e.ts";
const SANDBOX_SITE_ID = "-99";
const LEGACY_FILE_NAME = "mindbody-live-e2e.env";
const ENTRY_POINT = "scripts/live-e2e.sh";
const TRUTHY = new Set(["1", "true", "yes", "on"]);

/** Live-tier names only; no value is ever a literal in this file. */
const SECRET_NAMES = [
  "MINDBODY_TEST_API_KEY",
  "MINDBODY_TEST_SOURCE_NAME",
  "MINDBODY_TEST_SOURCE_PASSWORD",
] as const;

/** The server's namespace is cleared from the test process; the tier builds its own child env. */
const SERVER_SECRET_NAMES = [
  "MINDBODY_API_KEY",
  "MINDBODY_SITE_ID",
  "MINDBODY_SOURCE_NAME",
  "MINDBODY_SOURCE_PASSWORD",
  "MINDBODY_API_URL",
];

class UsageError extends Error {}
/** A refusal before any test ran: the caller must not read the exit code as a test failure. */
class RefusalError extends Error {}
/** A locally generated diagnostic that is safe to print (it cannot contain a secret value). */
class SafeError extends Error {}

export interface LiveE2EContext extends SatContext {
  env: NodeJS.ProcessEnv;
  fileExists: (path: string) => boolean;
  readFile: (path: string) => string;
  stdinIsTTY: boolean;
  promptSecret: (query: string) => Promise<string>;
  note: (message: string) => void;
  warn: (message: string) => void;
}

export function defaultLiveE2EContext(): LiveE2EContext {
  return {
    ...defaultSatContext(),
    env: process.env,
    fileExists: existsSync,
    readFile: (path) => readFileSync(path, "utf8"),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    promptSecret: (query) => askMasked(query),
    note: (message) => console.error(message),
    warn: (message) => console.error(`warning: ${message}`),
  };
}

export function usageText(): string {
  return [
    `Usage: ${ENTRY_POINT} [-h | --help]`,
    "",
    "Supplies sandbox credentials to the LIVE E2E tier and runs it.",
    "",
    "  -h, --help     This message.",
    "",
    "Credentials are resolved from the sandbox 1Password service account token",
    "and ~/.config/mindbody/sandbox.env, and passed to the test process as",
    "MINDBODY_TEST_API_KEY, MINDBODY_TEST_SOURCE_NAME and",
    "MINDBODY_TEST_SOURCE_PASSWORD. Values already in the environment win; a",
    "masked prompt is used only for values that cannot be resolved there.",
    "No saved credential file is read or written, and .env files are not loaded.",
    "--save and --no-load are gone. Exit 2 means the wrapper refused to run;",
    "any other code came from the test tier.",
    "",
    "Optional: MINDBODY_TEST_SITE_ID (must be -99), MINDBODY_TEST_API_URL, and",
    "SKIP_LIVE_E2E=1 to skip the tier entirely. See tests/live/README.md.",
  ].join("\n");
}

/** Same opt-out vocabulary as isTruthyFlag in tests/live/live-config.ts. */
export function isSkipRequested(env: NodeJS.ProcessEnv): boolean {
  const raw = env.SKIP_LIVE_E2E;
  return raw !== undefined && TRUTHY.has(raw.trim().toLowerCase());
}

/** Every path the removed --save mode could write. Existence only; never read. */
export function legacyCredentialPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const paths = [join(home, ".config", LEGACY_FILE_NAME)];
  const xdg = env.XDG_CONFIG_HOME?.trim();
  // The old script resolved a relative XDG_CONFIG_HOME against $HOME as well.
  if (xdg) paths.push(resolve(home, xdg, LEGACY_FILE_NAME));
  // The old script resolved a relative override against $HOME (old line 189).
  const override = env.MINDBODY_LIVE_E2E_CREDENTIAL_FILE?.trim();
  if (override) paths.push(resolve(home, override));
  return [...new Set(paths)];
}

function warnLegacyFiles(ctx: LiveE2EContext): void {
  for (const path of legacyCredentialPaths(ctx.env, ctx.home)) {
    if (ctx.fileExists(path)) {
      ctx.warn(`a saved credential file exists at ${path}; it is not read, and should be deleted because it may contain credentials.`);
    }
  }
}

export function missingNames(env: NodeJS.ProcessEnv): string[] {
  return SECRET_NAMES.filter((name) => !env[name]?.trim());
}

/** The test namespace maps back to the keys in the sandbox references file. */
export function refKeyFor(testName: string): string {
  if (!SECRET_NAMES.includes(testName as (typeof SECRET_NAMES)[number])) {
    throw new Error(`unknown live-tier credential name: ${testName}`);
  }
  return `MINDBODY_${testName.slice("MINDBODY_TEST_".length)}`;
}

/** Only the missing keys are injected, and every one must be an op:// reference. */
export function requiredRefs(text: string, missing: string[], refPath: string): Record<string, string> {
  const parsed = parseRefFile(text);
  const refs: Record<string, string> = {};
  for (const name of missing) {
    const key = refKeyFor(name);
    const ref = parsed[key]?.trim();
    if (!ref) {
      throw new SafeError(`${refPath} is missing ${key}; see docs/SECRETS.md for the sandbox reference file`);
    }
    // A literal value in the refs file would be quoted by `op inject` on stderr.
    // Name the key only, so the diagnostic can never print the value.
    if (!ref.startsWith("op://")) {
      throw new SafeError(`${refPath} has a literal value for ${key}; only op:// references are allowed. Remove the value and see docs/SECRETS.md.`);
    }
    refs[key] = ref;
  }
  return refs;
}

export function toTestValues(resolved: Record<string, string>, missing: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of missing) {
    const key = refKeyFor(name);
    const value = resolved[key];
    if (value === undefined || value.trim() === "") {
      throw new SafeError(`1Password returned no value for ${key}`);
    }
    values[name] = value;
  }
  return values;
}

/** Test-process environment: resolved values in, SAT and server secrets out. */
export function childEnvironment(
  env: NodeJS.ProcessEnv,
  values: Record<string, string>
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = { ...env };
  for (const name of SECRET_NAMES) child[name] = values[name] ?? env[name];
  child.MINDBODY_TEST_SITE_ID = SANDBOX_SITE_ID;
  for (const name of SERVER_SECRET_NAMES) child[name] = undefined;
  child[SAT_ENV_VAR] = undefined;
  child[REF_FILE_ENV] = undefined;
  return child;
}

export function livePlan(
  env: NodeJS.ProcessEnv,
  values: Record<string, string>
): CommandSpec {
  return {
    command: process.execPath,
    // --no-env-file: a plaintext .env in the repo must not supply credentials
    // to this process or put the server secrets back into the test child.
    args: ["--no-env-file", "test", LIVE_TIER_PATH],
    env: childEnvironment(env, values),
    stdio: "inherit",
    cwd: REPO_ROOT,
  };
}

/** Check every argument: --save is refused even when --help comes first. */
export function parseArgs(argv: string[]): boolean {
  let help = false;
  for (const arg of argv) {
    if (arg === "--save" || arg === "--no-load") {
      throw new UsageError(`unknown option: ${arg} (saved credential files were removed; see issue #95)`);
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    throw new UsageError("unknown option (only -h/--help is accepted)");
  }
  return help;
}

async function run(ctx: LiveE2EContext): Promise<number> {
  const { env } = ctx;
  // Local existence check only: it opens no file, raises no keychain dialog and
  // reaches no network, so even a skip or a site refusal reports a stale file.
  warnLegacyFiles(ctx);
  const siteId = env.MINDBODY_TEST_SITE_ID?.trim();
  if (siteId && siteId !== SANDBOX_SITE_ID) {
    throw new RefusalError(
      `MINDBODY_TEST_SITE_ID is "${siteId}", not the sandbox (${SANDBOX_SITE_ID}); ` +
        "the live tier refuses to write to a live site."
    );
  }
  // Do this before any 1Password, OS-store or file call: an explicit opt-out
  // must not raise a keychain dialog or reach the network just to skip.
  if (isSkipRequested(env)) {
    ctx.note(`SKIP_LIVE_E2E is set; the live tier is skipped (site ${SANDBOX_SITE_ID}).`);
    return 0;
  }
  if (env[REF_FILE_ENV]) {
    ctx.note(`Ignoring ${REF_FILE_ENV}; the live tier always reads the sandbox references file.`);
  }

  const missing = missingNames(env);
  const values: Record<string, string> = {};
  let problem = "";
  if (missing.length > 0) {
    try {
      // readSat deliberately omits stdout/stderr from its failure message.
      // readSat refuses an empty token, so this cannot silently fall back to
      // the signed-in 1Password session and reach the prod vault.
      const sat = await readSat("sandbox", ctx).catch((error) => {
        throw new SafeError(error instanceof Error ? error.message : String(error));
      });
      const refPath = profileConfig("sandbox", ctx.home).refFile;
      if (!ctx.fileExists(refPath)) {
        throw new SafeError(`sandbox references file not found at ${refPath}; see docs/SECRETS.md`);
      }
      const refs = requiredRefs(ctx.readFile(refPath), missing, refPath);
      const resolved = await resolveRefs(refs, sat, ctx.runner).catch(() => {
        // op's stderr can quote a literal value someone put in the refs file.
        throw new Error("1Password could not resolve the sandbox references");
      });
      Object.assign(values, toTestValues(resolved, missing));
    } catch (error) {
      problem = error instanceof SafeError
        ? error.message
        : "1Password could not resolve the sandbox references (its diagnostic was not printed because it may contain a value)";
    }
  }

  const stillMissing = missing.filter((name) => !values[name]);
  if (stillMissing.length > 0) {
    if (!ctx.stdinIsTTY) {
      throw new RefusalError(
        `Missing ${stillMissing.join(", ")}; ${problem}; ` +
          "stdin is not a terminal. Set them in the environment, or install the sandbox " +
          "service account token and references file. No saved credential file is read."
      );
    }
    if (problem) ctx.warn(`1Password resolution failed: ${problem}`);
    for (const name of stillMissing) {
      const value = await ctx.promptSecret(`${name}: `);
      if (!value.trim()) throw new RefusalError(`${name} cannot be blank.`);
      values[name] = value;
    }
  }

  ctx.note(`Mindbody LIVE E2E tier — sandbox credentials from ${missing.length === 0 ? "the environment" : "1Password or the terminal"}.`);
  ctx.note(`Running: bun test ${LIVE_TIER_PATH} (site ${SANDBOX_SITE_ID})`);
  return (await ctx.runner.run(livePlan(env, values))).exitCode;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  ctx: LiveE2EContext = defaultLiveE2EContext()
): Promise<number> {
  try {
    const help = parseArgs(argv);
    if (help) {
      ctx.note(usageText());
      return 0;
    }
    return await run(ctx);
  } catch (error) {
    if (error instanceof UsageError || error instanceof RefusalError) {
      ctx.warn(error.message);
      if (error instanceof UsageError) ctx.warn(usageText());
      return 2;
    }
    // Anything that reaches here happened before the test child started.
    ctx.warn(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
