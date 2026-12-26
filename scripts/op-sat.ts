#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform as hostPlatform } from "node:os";

export type Profile = "prod" | "sandbox";
export type SatOperation = "read" | "install";

export const SERVICE_NAME = "op-service-account";
export const SAT_ENV_VAR = "OP_SERVICE_ACCOUNT_TOKEN";
export const LINUX_SERVICE_ATTR = "mindbody-op-sat";

export interface ProfileConfig {
  profile: Profile;
  account: string;
  vault: string;
  refFile: string;
  entry: string;
  label: string;
}

export function profileConfig(
  profile: Profile,
  home: string = homedir(),
): ProfileConfig {
  if (profile !== "prod" && profile !== "sandbox") {
    throw new Error(
      `Unknown 1Password profile: ${profile}; expected prod or sandbox`,
    );
  }
  const isProd = profile === "prod";
  return {
    profile,
    account: isProd ? "mindbody-prod" : "mindbody-sandbox",
    vault: isProd ? "MindbodyMCP Prod" : "MindbodyMCP Sandbox",
    refFile: join(home, ".config", "mindbody", `${profile}.env`),
    entry: isProd ? "src/index.ts" : "scripts/dev-sandbox.ts",
    label: isProd
      ? "MindbodyMCP prod 1Password SAT"
      : "MindbodyMCP sandbox 1Password SAT",
  };
}

export interface CommandSpec {
  command: string;
  args: string[];
  input?: string;
  env?: Record<string, string | undefined>;
  stdio?: "pipe" | "inherit";
  cwd?: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface Runner {
  run(spec: CommandSpec): CommandResult | Promise<CommandResult>;
}

function ignoreStdinClosedByChildExitingEarly(): void {}

export const defaultRunner: Runner = {
  run(spec) {
    return new Promise<CommandResult>((resolve, reject) => {
      const inherit = spec.stdio === "inherit";
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env ? { ...process.env, ...spec.env } : undefined,
        stdio: inherit ? "inherit" : ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      if (!inherit) {
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr?.on("data", (chunk: string) => {
          stderr += chunk;
        });
      }

      child.once("error", reject);
      child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));

      if (!inherit) {
        child.stdin?.on("error", ignoreStdinClosedByChildExitingEarly);
        child.stdin?.end(spec.input ?? "");
      }
    });
  },
};

export interface SatContext {
  runner: Runner;
  platform: NodeJS.Platform;
  home: string;
  localAppData: string;
  readStdin: () => Promise<string>;
}

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const CTRL_Z = "\u001a";
const ESCAPE_SEQUENCE_START = "\u001b";

function stripControlChars(value: string): string {
  return Array.from(value)
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("");
}

export function askMasked(query: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    const isWindows = process.platform === "win32";
    const eofChar = isWindows ? CTRL_Z : CTRL_D;
    let password = "";

    stderr.write(query);

    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    const cleanup = () => {
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
    };

    const onData = (chunk: string) => {
      const lineEnd = chunk.search(/[\r\n]/);
      if (lineEnd !== -1 || chunk === eofChar) {
        const remaining = lineEnd === -1 ? "" : chunk.slice(0, lineEnd);
        const clean = stripControlChars(remaining);
        password += clean;
        stderr.write("*".repeat(clean.length));
        cleanup();
        stderr.write("\n");
        resolve(password);
        return;
      }

      if (chunk === CTRL_C) {
        cleanup();
        stderr.write("\n");
        process.exit(130);
      }

      if (chunk === "\b" || chunk === "\x7f") {
        if (password.length > 0) {
          password = password.slice(0, -1);
          if (stderr.isTTY) {
            stderr.moveCursor(-1, 0);
            stderr.clearLine(1);
          }
        }
        return;
      }

      if (chunk.startsWith(ESCAPE_SEQUENCE_START)) return;

      const clean = stripControlChars(chunk);
      if (clean.length > 0) {
        password += clean;
        stderr.write("*".repeat(clean.length));
      }
    };

    stdin.on("data", onData);
  });
}

export function defaultSatContext(): SatContext {
  return {
    runner: defaultRunner,
    platform: hostPlatform(),
    home: homedir(),
    localAppData: process.env.LOCALAPPDATA ?? "",
    readStdin: () =>
      process.stdin.isTTY
        ? askMasked("Please enter the SAT: ")
        : Promise.resolve(readFileSync(0, "utf8")),
  };
}

export const MACOS_MAX_COMMAND_LENGTH = 4000;

function quoteForSecurity(value: string): string {
  if (!/^[\x20-\x7e]*$/.test(value)) {
    throw new Error("The macOS Keychain installer accepts only single-line printable ASCII secrets; nothing was stored");
  }
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

function macosInstallCommands(slot: SecretSlot, secret: string): string {
  const item = `-a ${quoteForSecurity(slot.macAccount)} -s ${quoteForSecurity(slot.macService)}`;
  const add = `add-generic-password ${item} -l ${quoteForSecurity(slot.label)} -w ${quoteForSecurity(secret)}`;
  if (add.length > MACOS_MAX_COMMAND_LENGTH) {
    throw new Error("The secret is too long for the macOS Keychain installer, which would truncate it; nothing was stored");
  }
  return `delete-generic-password ${item}\n${add}\n`;
}

export interface SecretSlot {
  macService: string;
  macAccount: string;
  label: string;
  linuxService: string;
  linuxAccount: string;
  windowsDir: string;
  windowsFile: string;
}

export type SecretOperation = "read" | "install" | "delete";

export function satSlot(profile: Profile, home: string = homedir()): SecretSlot {
  const config = profileConfig(profile, home);
  return {
    macService: SERVICE_NAME,
    macAccount: config.account,
    label: config.label,
    linuxService: LINUX_SERVICE_ATTR,
    linuxAccount: profile,
    windowsDir: "mindbody-op-sat",
    windowsFile: `${profile}.bin`,
  };
}

export function secretStoreCommand(
  operation: SecretOperation,
  slot: SecretSlot,
  ctx: Pick<SatContext, "platform" | "localAppData">,
  options: { input?: string } = {},
): CommandSpec {
  const input = options.input === undefined ? {} : { input: options.input };
  if (ctx.platform === "darwin") {
    if (operation === "read") {
      return { command: "security", args: ["find-generic-password", "-a", slot.macAccount, "-s", slot.macService, "-w"] };
    }
    if (operation === "delete") {
      return { command: "security", args: ["delete-generic-password", "-a", slot.macAccount, "-s", slot.macService] };
    }
    return { command: "security", args: ["-i"], input: macosInstallCommands(slot, options.input ?? "") };
  }
  if (ctx.platform === "win32") {
    if (!ctx.localAppData) {
      throw new Error("LOCALAPPDATA is not set; cannot locate the Windows secret store");
    }
    const path = join(ctx.localAppData, slot.windowsDir, slot.windowsFile);
    const scripts: Record<SecretOperation, string[]> = {
      read: [
        "Add-Type -AssemblyName System.Security",
        "$e=[IO.File]::ReadAllBytes($env:MB_OP_SAT_PATH)",
        "$b=[System.Security.Cryptography.ProtectedData]::Unprotect($e,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($b))",
      ],
      install: [
        "Add-Type -AssemblyName System.Security",
        "[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($env:MB_OP_SAT_PATH)) | Out-Null",
        "$b=[System.Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd().Trim())",
        "$e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[IO.File]::WriteAllBytes($env:MB_OP_SAT_PATH,$e)",
        'icacls $env:MB_OP_SAT_PATH /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null',
        "if ($LASTEXITCODE -ne 0) { throw 'icacls could not restrict the secret file' }",
      ],
      delete: ["if (Test-Path -LiteralPath $env:MB_OP_SAT_PATH) { Remove-Item -LiteralPath $env:MB_OP_SAT_PATH -Force }"],
    };
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", scripts[operation].join("; ")],
      env: { MB_OP_SAT_PATH: path },
      ...input,
    };
  }
  const attributes = ["service", slot.linuxService, "account", slot.linuxAccount];
  if (operation === "read") return { command: "secret-tool", args: ["lookup", ...attributes] };
  if (operation === "delete") return { command: "secret-tool", args: ["clear", ...attributes] };
  return { command: "secret-tool", args: ["store", "--label", slot.label, ...attributes], ...input };
}

export function storeCommandFor(
  operation: SatOperation,
  profile: Profile,
  ctx: Pick<SatContext, "platform" | "home" | "localAppData">,
  options: { input?: string } = {},
): CommandSpec {
  return secretStoreCommand(operation, satSlot(profile, ctx.home), ctx, options);
}

export function vaultListHasOnly(stdout: string, vault: string): boolean {
  try {
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed) || parsed.length !== 1) return false;
    return parsed[0]?.name === vault;
  } catch {
    return false;
  }
}

export async function readSat(
  profile: Profile,
  ctx: SatContext = defaultSatContext(),
): Promise<string> {
  const result = await ctx.runner.run(storeCommandFor("read", profile, ctx));
  if (result.exitCode !== 0) {
    throw new Error(
      `Unable to read 1Password service account token (SAT) for ${profile} from the OS store`,
    );
  }
  const token = result.stdout.trim();
  if (!token) {
    throw new Error(
      `The 1Password service account token (SAT) for ${profile} is empty; refusing to fall back to the signed-in session`,
    );
  }
  return token;
}

export async function installSat(
  profile: Profile,
  ctx: SatContext = defaultSatContext(),
): Promise<void> {
  const input = (await ctx.readStdin()).trim();
  if (!input) {
    throw new Error(
      `No 1Password service account token (SAT) was entered for ${profile}; nothing was stored`,
    );
  }
  const result = await ctx.runner.run(
    storeCommandFor("install", profile, ctx, { input }),
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Unable to store the 1Password service account token (SAT) for ${profile} in the OS store`,
    );
  }
  if ((await readSat(profile, ctx)) !== input) {
    throw new Error(
      `The 1Password service account token (SAT) for ${profile} did not read back as entered; install it again`,
    );
  }
}

export interface DoctorStatus {
  satReadable: boolean;
  serviceAccount: boolean;
  expectedVault: boolean;
}

export async function doctor(
  profile: Profile,
  ctx: SatContext = defaultSatContext(),
): Promise<DoctorStatus> {
  const config = profileConfig(profile, ctx.home);
  const status: DoctorStatus = {
    satReadable: false,
    serviceAccount: false,
    expectedVault: false,
  };
  let sat: string | undefined;
  try {
    sat = await readSat(profile, ctx);
    status.satReadable = true;
  } catch {
    status.satReadable = false;
  }
  if (sat !== undefined) {
    const childEnv = { [SAT_ENV_VAR]: sat };
    const who = await ctx.runner.run({
      command: "op",
      args: ["whoami"],
      env: childEnv,
    });
    status.serviceAccount =
      who.exitCode === 0 && /SERVICE_ACCOUNT/i.test(who.stdout);
    const vaults = await ctx.runner.run({
      command: "op",
      args: ["vault", "list", "--format=json"],
      env: childEnv,
    });
    status.expectedVault =
      vaults.exitCode === 0 && vaultListHasOnly(vaults.stdout, config.vault);
  }
  console.log(`sat_readable=${status.satReadable}`);
  console.log(`op_whoami_service_account=${status.serviceAccount}`);
  console.log(`op_vault_exact=${status.expectedVault}`);
  return status;
}

export async function main(
  argv: string[],
  ctx: SatContext = defaultSatContext(),
): Promise<number> {
  const [command, profileArg] = argv;
  const usage =
    "usage: bun run scripts/op-sat.ts <install|read|doctor> <prod|sandbox>";
  if (command !== "install" && command !== "read" && command !== "doctor") {
    console.error(usage);
    return 2;
  }
  if (profileArg !== "prod" && profileArg !== "sandbox") {
    console.error(usage);
    return 2;
  }
  if (command === "read") {
    console.log(await readSat(profileArg, ctx));
    return 0;
  }
  if (command === "install") {
    await installSat(profileArg, ctx);
    console.log();
    console.log(`SAT stored for ${profileArg}`);
    return 0;
  }
  const status = await doctor(profileArg, ctx);
  return Object.values(status).every(Boolean) ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
