#!/usr/bin/env bun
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
import { isTruthyFlag } from "../tests/live/live-config.js";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LIVE_TIER_PATH = "./tests/live/mindbody-live.e2e.ts";
const SANDBOX_SITE_ID = "-99";
const LEGACY_FILE_NAME = "mindbody-live-e2e.env";
const ENTRY_POINT = "scripts/live-e2e.sh";

const SECRET_NAMES = [
  "MINDBODY_TEST_API_KEY",
  "MINDBODY_TEST_SOURCE_NAME",
  "MINDBODY_TEST_SOURCE_PASSWORD",
] as const;

const SERVER_SECRET_NAMES = [
  "MINDBODY_API_KEY",
  "MINDBODY_SITE_ID",
  "MINDBODY_SOURCE_NAME",
  "MINDBODY_SOURCE_PASSWORD",
  "MINDBODY_API_URL",
];

class UsageError extends Error {}
class RefusedBeforeAnyTestError extends Error {}
class DiagnosticWithoutSecretValueError extends Error {}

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

export function isSkipRequested(env: NodeJS.ProcessEnv): boolean {
  return isTruthyFlag(env.SKIP_LIVE_E2E);
}

export function legacyCredentialPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const paths = [join(home, ".config", LEGACY_FILE_NAME)];
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) paths.push(resolve(home, xdg, LEGACY_FILE_NAME));
  const override = env.MINDBODY_LIVE_E2E_CREDENTIAL_FILE?.trim();
  if (override) paths.push(resolve(home, override));
  return [...new Set(paths)];
}

function warnAboutLegacyCredentialFilesWithoutOpeningThem(ctx: LiveE2EContext): void {
  for (const path of legacyCredentialPaths(ctx.env, ctx.home)) {
    if (ctx.fileExists(path)) {
      ctx.warn(`a saved credential file exists at ${path}; it is not read, and should be deleted because it may contain credentials.`);
    }
  }
}

export function missingNames(env: NodeJS.ProcessEnv): string[] {
  return SECRET_NAMES.filter((name) => !env[name]?.trim());
}

export function refKeyFor(testName: string): string {
  if (!SECRET_NAMES.includes(testName as (typeof SECRET_NAMES)[number])) {
    throw new Error(`unknown live-tier credential name: ${testName}`);
  }
  return `MINDBODY_${testName.slice("MINDBODY_TEST_".length)}`;
}

export function requiredRefs(text: string, missing: string[], refPath: string): Record<string, string> {
  const parsed = parseRefFile(text);
  const refs: Record<string, string> = {};
  for (const name of missing) {
    const key = refKeyFor(name);
    const ref = parsed[key]?.trim();
    if (!ref) {
      throw new DiagnosticWithoutSecretValueError(`${refPath} is missing ${key}; see docs/SECRETS.md for the sandbox reference file`);
    }
    if (!ref.startsWith("op://")) {
      throw new DiagnosticWithoutSecretValueError(`${refPath} has a literal value for ${key}; only op:// references are allowed. Remove the value and see docs/SECRETS.md.`);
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
      throw new DiagnosticWithoutSecretValueError(`1Password returned no value for ${key}`);
    }
    values[name] = value;
  }
  return values;
}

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
    args: ["--no-env-file", "test", LIVE_TIER_PATH],
    env: childEnvironment(env, values),
    stdio: "inherit",
    cwd: REPO_ROOT,
  };
}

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

function refuseNonSandboxSite(env: NodeJS.ProcessEnv): void {
  const siteId = env.MINDBODY_TEST_SITE_ID?.trim();
  if (siteId && siteId !== SANDBOX_SITE_ID) {
    throw new RefusedBeforeAnyTestError(
      `MINDBODY_TEST_SITE_ID is "${siteId}", not the sandbox (${SANDBOX_SITE_ID}); ` +
        "the live tier refuses to write to a live site."
    );
  }
}

async function run(ctx: LiveE2EContext): Promise<number> {
  const { env } = ctx;
  warnAboutLegacyCredentialFilesWithoutOpeningThem(ctx);
  refuseNonSandboxSite(env);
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
      const sat = await readSat("sandbox", ctx).catch((error) => {
        throw new DiagnosticWithoutSecretValueError(error instanceof Error ? error.message : String(error));
      });
      const refPath = profileConfig("sandbox", ctx.home).refFile;
      if (!ctx.fileExists(refPath)) {
        throw new DiagnosticWithoutSecretValueError(`sandbox references file not found at ${refPath}; see docs/SECRETS.md`);
      }
      const refs = requiredRefs(ctx.readFile(refPath), missing, refPath);
      const resolved = await resolveRefs(refs, sat, ctx.runner).catch(() => {
        throw new Error("op inject failed; its stderr is withheld because it can quote a literal value");
      });
      Object.assign(values, toTestValues(resolved, missing));
    } catch (error) {
      problem = error instanceof DiagnosticWithoutSecretValueError
        ? error.message
        : "1Password could not resolve the sandbox references (its diagnostic was not printed because it may contain a value)";
    }
  }

  const stillMissing = missing.filter((name) => !values[name]);
  if (stillMissing.length > 0) {
    if (!ctx.stdinIsTTY) {
      throw new RefusedBeforeAnyTestError(
        `Missing ${stillMissing.join(", ")}; ${problem}; ` +
          "stdin is not a terminal. Set them in the environment, or install the sandbox " +
          "service account token and references file. No saved credential file is read."
      );
    }
    if (problem) ctx.warn(`1Password resolution failed: ${problem}`);
    for (const name of stillMissing) {
      const value = await ctx.promptSecret(`${name}: `);
      if (!value.trim()) throw new RefusedBeforeAnyTestError(`${name} cannot be blank.`);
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
    if (error instanceof UsageError || error instanceof RefusedBeforeAnyTestError) {
      ctx.warn(error.message);
      if (error instanceof UsageError) ctx.warn(usageText());
      return 2;
    }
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
