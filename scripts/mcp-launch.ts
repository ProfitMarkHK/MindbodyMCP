#!/usr/bin/env bun
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SAT_ENV_VAR,
  defaultSatContext,
  profileConfig,
  readSat,
  type CommandSpec,
  type Profile,
  type SatContext,
} from "./op-sat.js";
import { ALLOW_WRITES_FLAG, CONFIRM_PROD_WRITES_FLAG, READ_ONLY_FLAGS } from "../src/readOnly.js";

export const REF_FILE_ENV = "MINDBODY_OP_REF_FILE";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export interface LaunchContext extends SatContext {
  env: NodeJS.ProcessEnv;
}

export function defaultLaunchContext(): LaunchContext {
  return { ...defaultSatContext(), env: process.env };
}

export function refFilePath(profile: Profile, env: NodeJS.ProcessEnv, home: string = homedir()): string {
  const config = profileConfig(profile, home);
  return env[REF_FILE_ENV] || config.refFile;
}

export const DEV_RUN_REF_KEYS: ReadonlySet<string> = new Set(["MB_OAUTH_CLIENT_ID", "MB_OAUTH_CLIENT_SECRET"]);

const SANDBOX_SITE_ID = "-99";

export function devRunEnv(env: NodeJS.ProcessEnv, refs: Record<string, string>): Record<string, string> {
  const explicit = env.MB_OAUTH_CLIENT_TYPE?.trim();
  if (explicit) return { MB_OAUTH_CLIENT_TYPE: explicit };
  return env.MB_OAUTH_CLIENT_SECRET || refs.MB_OAUTH_CLIENT_SECRET ? { MB_OAUTH_CLIENT_TYPE: "web" } : {};
}

export function parseRefFile(text: string, extraKeys: ReadonlySet<string> = new Set()): Record<string, string> {
  const refs: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const key = trimmed.slice(0, separator).trim();
    const rawValue = trimmed.slice(separator + 1).trim();
    const value = rawValue.replace(/^["']/, "").replace(/["']$/, "");
    if (/^MINDBODY_[A-Z0-9_]+$/.test(key)) refs[key] = value;
    else if (extraKeys.has(key)) {
      if (!value.startsWith("op://")) throw new Error(`${key} in the reference file must be an op:// pointer, not a value`);
      refs[key] = value;
    }
  }
  return refs;
}

export function readRefFile(
  profile: Profile,
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
  extraKeys: ReadonlySet<string> = new Set()
): Record<string, string> {
  const path = refFilePath(profile, env, home);
  if (!existsSync(path)) {
    throw new Error(
      `No 1Password reference file at ${path}; create it from config/op-refs/${profile}.env.example or set ${REF_FILE_ENV}`
    );
  }
  return parseRefFile(readFileSync(path, "utf8"), extraKeys);
}

export function buildInjectSpec(inFilePath: string, sat: string): CommandSpec {
  return {
    command: "op",
    args: ["inject", "--in-file", inFilePath],
    env: { [SAT_ENV_VAR]: sat },
    cwd: REPO_ROOT,
  };
}

export function buildInjectTemplate(refs: Record<string, string>): string {
  return Object.entries(refs)
    .map(([key, ref]) => `${key}={{ ${ref} }}\n`)
    .join("");
}

function injectedValuesVerbatim(stdout: string, keys: string[]): Record<string, string> {
  const lines = stdout.split(/\r?\n/);
  return Object.fromEntries(
    keys.flatMap((key) => {
      const line = lines.find((candidate) => candidate.startsWith(`${key}=`));
      return line === undefined ? [] : [[key, line.slice(key.length + 1)]];
    })
  );
}

export async function resolveRefs(
  refs: Record<string, string>,
  sat: string,
  runner: SatContext["runner"]
): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "mindbody-op-inject-"));
  try {
    const templatePath = join(dir, "refs.tpl");
    writeFileSync(templatePath, buildInjectTemplate(refs), { mode: 0o600 });
    const result = await runner.run(buildInjectSpec(templatePath, sat));
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "op inject failed");
    return injectedValuesVerbatim(result.stdout, Object.keys(refs));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const DEV_SCRIPTS: ReadonlySet<string> = new Set([
  "scripts/oauth-probe.ts",
  "scripts/mb-auth-check.ts",
  "scripts/mb-web-login.ts",
]);

export const PROD_DEV_SCRIPTS: ReadonlySet<string> = new Set(["scripts/oauth-probe.ts"]);

export const CONFIRM_PROD_FLAG = "--confirm-prod";
export { ALLOW_WRITES_FLAG, CONFIRM_PROD_WRITES_FLAG, READ_ONLY_FLAGS };

export const LAUNCH_USAGE =
  "usage: mcp-launch <sandbox|prod> [--read-only|--no-writes|--allow-writes --confirm-prod-writes] [--confirm-prod] [--run <dev script> [args…]] [--transport <stdio|sse|http> --port <number> --host <host>]";

export interface DevRun {
  script: string;
  args: string[];
  confirmedProd?: boolean;
}

export interface LaunchModeOptions {
  readOnly?: boolean;
  allowWrites?: boolean;
}

export interface LaunchArgs extends LaunchModeOptions {
  profile: Profile;
  run?: DevRun;
  serverArgs?: string[];
}

export const SERVER_FLAG_NAMES: ReadonlySet<string> = new Set([
  "--transport",
  "-t",
  "--port",
  "-p",
  "--host",
  "--ssl-cert",
  "--ssl-key",
]);

const TRANSPORT_VALUES: ReadonlySet<string> = new Set(["stdio", "sse", "http"]);

function parseServerArgs(args: string[]): string[] {
  const parsed: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!SERVER_FLAG_NAMES.has(flag) || value === undefined || value.length === 0) {
      throw new Error(LAUNCH_USAGE);
    }
    if ((flag === "--transport" || flag === "-t") && !TRANSPORT_VALUES.has(value.toLowerCase())) {
      throw new Error(LAUNCH_USAGE);
    }
    if ((flag === "--port" || flag === "-p") && !/^\d+$/.test(value)) {
      throw new Error(LAUNCH_USAGE);
    }
    parsed.push(flag, value);
  }
  return parsed;
}

export function parseLaunchArgs(argv: string[]): LaunchArgs {
  const runIndex = argv.indexOf("--run");
  const head = runIndex === -1 ? argv : argv.slice(0, runIndex);
  const tail = runIndex === -1 ? [] : argv.slice(runIndex);
  const readOnly = head.some((arg) => READ_ONLY_FLAGS.has(arg));
  const allowWrites = head.includes(ALLOW_WRITES_FLAG);
  const confirmProdWrites = head.includes(CONFIRM_PROD_WRITES_FLAG);
  if (readOnly && allowWrites) {
    throw new Error(`${ALLOW_WRITES_FLAG} cannot be combined with --read-only/--no-writes`);
  }
  if (confirmProdWrites && !allowWrites) {
    throw new Error(`${CONFIRM_PROD_WRITES_FLAG} requires ${ALLOW_WRITES_FLAG}`);
  }

  const [profile, ...rest] = [
    ...head.filter((arg) => !READ_ONLY_FLAGS.has(arg) && arg !== ALLOW_WRITES_FLAG && arg !== CONFIRM_PROD_WRITES_FLAG),
    ...tail,
  ];
  if (confirmProdWrites && profile !== "prod") {
    throw new Error(`${CONFIRM_PROD_WRITES_FLAG} is for prod only`);
  }
  if (profile === "prod" && allowWrites && !confirmProdWrites) {
    throw new Error(`${ALLOW_WRITES_FLAG} requires ${CONFIRM_PROD_WRITES_FLAG}`);
  }
  const confirmProd = rest[0] === CONFIRM_PROD_FLAG;
  const parsed: LaunchArgs = { profile: profile as Profile };
  if (readOnly) parsed.readOnly = true;
  if (allowWrites) parsed.allowWrites = true;
  if (runIndex === -1) {
    if (confirmProd) throw new Error(LAUNCH_USAGE);
    const serverArgs = parseServerArgs(rest);
    if (serverArgs.length > 0) parsed.serverArgs = serverArgs;
    return parsed;
  }
  const [flag, script, ...args] = confirmProd ? rest.slice(1) : rest;
  if (flag === undefined) {
    if (confirmProd) throw new Error(LAUNCH_USAGE);
    return parsed;
  }
  if (flag !== "--run" || script === undefined) throw new Error(LAUNCH_USAGE);
  const normalised = script.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!DEV_SCRIPTS.has(normalised)) {
    throw new Error(`--run takes one of: ${[...DEV_SCRIPTS].join(", ")} (got ${script})`);
  }
  if (profile === "sandbox") {
    if (confirmProd) throw new Error(`${CONFIRM_PROD_FLAG} is for prod only`);
    return { ...parsed, run: { script: normalised, args } };
  }
  if (profile !== "prod") throw new Error(LAUNCH_USAGE);
  if (!confirmProd) throw new Error(`--run on prod needs ${CONFIRM_PROD_FLAG} before --run`);
  if (!PROD_DEV_SCRIPTS.has(normalised)) throw new Error(`${normalised} is not allowed on prod`);
  return { ...parsed, run: { script: normalised, args, confirmedProd: true } };
}

export function readOnlyEnvForLaunch(
  profile: Profile,
  env: NodeJS.ProcessEnv,
  options: LaunchModeOptions = {}
): string {
  if (options.readOnly) return "true";
  if (options.allowWrites) return "false";
  if (profile === "prod") return "true";
  const incoming = env.MCP_READ_ONLY?.trim();
  return incoming ? incoming : "false";
}

export function buildLaunchPlan(
  profile: Profile,
  values: Record<string, string>,
  home?: string,
  run?: DevRun,
  readOnlyValue?: string,
  serverArgs: readonly string[] = []
): CommandSpec {
  return {
    command: process.execPath,
    args: run
      ? ["run", run.script, ...run.args]
      : ["run", profileConfig(profile, home).entry, ...serverArgs],
    env: {
      ...values,
      [SAT_ENV_VAR]: undefined,
      ...(readOnlyValue === undefined ? {} : { MCP_READ_ONLY: readOnlyValue }),
    },
    stdio: "inherit",
    cwd: REPO_ROOT,
  };
}

export async function launch(
  profile: Profile,
  ctx: LaunchContext = defaultLaunchContext(),
  run?: DevRun,
  modeOptions: LaunchModeOptions = {},
  serverArgs: readonly string[] = []
): Promise<number> {
  if (run && profile !== "sandbox" && !(run.confirmedProd && PROD_DEV_SCRIPTS.has(run.script))) {
    throw new Error(`--run on prod needs ${CONFIRM_PROD_FLAG}`);
  }
  const refs = readRefFile(profile, ctx.env, ctx.home, run ? DEV_RUN_REF_KEYS : undefined);
  const values = await resolveRefs(refs, await readSat(profile, ctx), ctx.runner);
  const readOnlyValue = readOnlyEnvForLaunch(profile, ctx.env, modeOptions);
  const pinnedSite = profile === "sandbox" ? { MINDBODY_SITE_ID: SANDBOX_SITE_ID } : {};
  const runEnv = run ? { ...devRunEnv(ctx.env, refs), ...pinnedSite } : {};
  return (
    await ctx.runner.run(
      buildLaunchPlan(profile, { ...values, ...runEnv }, ctx.home, run, readOnlyValue, serverArgs)
    )
  ).exitCode;
}

if (import.meta.main) {
  try {
    const parsed = parseLaunchArgs(process.argv.slice(2));
    process.exitCode = await launch(
      parsed.profile,
      defaultLaunchContext(),
      parsed.run,
      parsed,
      parsed.serverArgs ?? []
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
