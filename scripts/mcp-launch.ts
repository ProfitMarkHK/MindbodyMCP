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

export function parseRefFile(text: string): Record<string, string> {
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
  }
  return refs;
}

export function readRefFile(
  profile: Profile,
  env: NodeJS.ProcessEnv,
  home: string = homedir()
): Record<string, string> {
  const path = refFilePath(profile, env, home);
  if (!existsSync(path)) {
    throw new Error(
      `No 1Password reference file at ${path}; create it from config/op-refs/${profile}.env.example or set ${REF_FILE_ENV}`
    );
  }
  return parseRefFile(readFileSync(path, "utf8"));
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

export const DEV_SCRIPTS: ReadonlySet<string> = new Set(["scripts/oauth-probe.ts"]);

export const PROD_DEV_SCRIPTS: ReadonlySet<string> = new Set(["scripts/oauth-probe.ts"]);

export const CONFIRM_PROD_FLAG = "--confirm-prod";

export const LAUNCH_USAGE = "usage: mcp-launch <sandbox|prod> [--confirm-prod] [--run <dev script> [args…]]";

export interface DevRun {
  script: string;
  args: string[];
  confirmedProd?: boolean;
}

export function parseLaunchArgs(argv: string[]): { profile: Profile; run?: DevRun } {
  const [profile, ...rest] = argv;
  const confirmProd = rest[0] === CONFIRM_PROD_FLAG;
  const [flag, script, ...args] = confirmProd ? rest.slice(1) : rest;
  if (flag === undefined) {
    if (confirmProd) throw new Error(LAUNCH_USAGE);
    return { profile: profile as Profile };
  }
  if (flag !== "--run" || script === undefined) throw new Error(LAUNCH_USAGE);
  const normalised = script.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!DEV_SCRIPTS.has(normalised)) {
    throw new Error(`--run takes one of: ${[...DEV_SCRIPTS].join(", ")} (got ${script})`);
  }
  if (profile === "sandbox") {
    if (confirmProd) throw new Error(`${CONFIRM_PROD_FLAG} is for prod only`);
    return { profile, run: { script: normalised, args } };
  }
  if (profile !== "prod") throw new Error(LAUNCH_USAGE);
  if (!confirmProd) throw new Error(`--run on prod needs ${CONFIRM_PROD_FLAG} before --run`);
  if (!PROD_DEV_SCRIPTS.has(normalised)) throw new Error(`${normalised} is not allowed on prod`);
  return { profile, run: { script: normalised, args, confirmedProd: true } };
}

export function buildLaunchPlan(profile: Profile, values: Record<string, string>, home?: string, run?: DevRun): CommandSpec {
  return {
    command: process.execPath,
    args: run ? ["run", run.script, ...run.args] : ["run", profileConfig(profile, home).entry],
    env: { ...values, [SAT_ENV_VAR]: undefined },
    stdio: "inherit",
    cwd: REPO_ROOT,
  };
}

export async function launch(profile: Profile, ctx: LaunchContext = defaultLaunchContext(), run?: DevRun): Promise<number> {
  if (run && profile !== "sandbox" && !(run.confirmedProd && PROD_DEV_SCRIPTS.has(run.script))) {
    throw new Error(`--run on prod needs ${CONFIRM_PROD_FLAG}`);
  }
  const refs = readRefFile(profile, ctx.env, ctx.home);
  const values = await resolveRefs(refs, await readSat(profile, ctx), ctx.runner);
  return (await ctx.runner.run(buildLaunchPlan(profile, values, ctx.home, run))).exitCode;
}

if (import.meta.main) {
  try {
    const { profile, run } = parseLaunchArgs(process.argv.slice(2));
    process.exitCode = await launch(profile, defaultLaunchContext(), run);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
