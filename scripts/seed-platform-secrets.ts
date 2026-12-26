#!/usr/bin/env bun
import { defaultSatContext, readSat, type CommandSpec, type Profile, type SatContext } from "./op-sat.js";
import { readRefFile, resolveRefs } from "./mcp-launch.js";
import { SANDBOX_SITE_ID } from "./dev-sandbox.js";

export type PlatformTarget = "railway" | "azure";

export interface SeedContext extends SatContext {
  env: NodeJS.ProcessEnv;
}

export function defaultSeedContext(): SeedContext {
  return { ...defaultSatContext(), env: process.env };
}

export function profileForEnvironment(environment: string): Profile {
  if (environment === "prod" || environment === "production") return "prod";
  if (environment === "sandbox") return "sandbox";
  throw new Error(`Cannot map environment ${environment} to a 1Password profile; expected prod, production or sandbox`);
}

export function buildRailwaySetCommand(key: string, service: string, environment: string, value: string): CommandSpec {
  return {
    command: "railway",
    args: ["variable", "set", key, "--stdin", "-s", service, "-e", environment, "--skip-deploys"],
    input: value,
  };
}

const AZ_READING_A_SHELL_PIPE = 'cat | az "$@"';

export function buildAzureSetCommand(secretName: string, vault: string, value: string): CommandSpec {
  const azArgs = ["keyvault", "secret", "set", "--vault-name", vault, "--name", secretName, "--file", "/dev/stdin"];
  return {
    command: "sh",
    args: ["-c", AZ_READING_A_SHELL_PIPE, "az", ...azArgs],
    input: value,
  };
}

export function azureSecretName(key: string, environment: string, prefix?: string): string {
  const base = prefix ?? environment;
  return `${base}-${key.toLowerCase().replace(/_/g, "-")}`;
}

export async function seed(
  platformArg: string,
  environment: string,
  ctx: SeedContext = defaultSeedContext()
): Promise<number> {
  if (platformArg !== "railway" && platformArg !== "azure") {
    throw new Error(`Unknown platform: ${platformArg}; expected railway or azure`);
  }
  if (platformArg === "azure" && ctx.platform === "win32") {
    throw new Error("Azure Key Vault seeding is unsupported on Windows; use macOS/Linux or WSL where /dev/stdin is available");
  }
  const profile = profileForEnvironment(environment);
  const service = ctx.env.RAILWAY_SERVICE;
  const vault = ctx.env.AZURE_KEYVAULT;
  if (platformArg === "railway" && !service) {
    throw new Error("RAILWAY_SERVICE is required to seed Railway variables");
  }
  if (platformArg === "azure" && !vault) {
    throw new Error("AZURE_KEYVAULT is required to seed Azure Key Vault secrets");
  }

  const refs = readRefFile(profile, ctx.env, ctx.home);
  const values = Object.entries({
    ...(profile === "sandbox" && { MINDBODY_SITE_ID: SANDBOX_SITE_ID }),
    ...(await resolveRefs(refs, await readSat(profile, ctx), ctx.runner)),
  });

  for (const [key, value] of values) {
    if (platformArg === "railway") {
      const result = await ctx.runner.run(buildRailwaySetCommand(key, service!, environment, value));
      if (result.exitCode !== 0) throw new Error(`Failed to seed ${key} to Railway`);
    } else {
      const name = azureSecretName(key, environment, ctx.env.AZURE_SECRET_PREFIX);
      const result = await ctx.runner.run(buildAzureSetCommand(name, vault!, value));
      if (result.exitCode !== 0) throw new Error(`Failed to seed ${key} to Azure Key Vault`);
    }
    console.log(`seeded ${key}`);
  }
  return 0;
}

export async function main(argv: string[], ctx: SeedContext = defaultSeedContext()): Promise<number> {
  const [platformArg, environment] = argv;
  if (!platformArg || !environment) {
    console.error("usage: bun run scripts/seed-platform-secrets.ts <railway|azure> <environment>");
    return 2;
  }
  return seed(platformArg, environment, ctx);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
