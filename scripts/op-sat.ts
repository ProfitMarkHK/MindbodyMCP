#!/usr/bin/env bun
/**
 * Local-only tooling for the 1Password SERVICE ACCOUNT TOKEN (SAT).
 *
 * The SAT authorizes the `op` CLI. It is NOT a Mindbody token: the Mindbody API key,
 * source name and source password live in 1Password and are resolved by `op inject`
 * from the ref files described in docs/SECRETS.md.
 *
 * The SAT itself is kept in the operating system's credential store:
 *   macOS    Keychain via `security`
 *   Windows  DPAPI-protected file under %LOCALAPPDATA%
 *   Linux    secret-tool (libsecret)
 *
 * Nothing here contacts Mindbody or publishes anything to a cloud platform.
 * `read` prints the SAT to stdout and nothing else; every other command prints
 * statuses or names only. Never pass the SAT as a command-line argument.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform as hostPlatform } from "node:os";

export type Profile = "prod" | "sandbox";
export type SatOperation = "read" | "install";

/** Service name under which the SAT is stored in the OS credential store. */
export const SERVICE_NAME = "op-service-account";
/** Name of the child-process variable `op` reads; never set on the parent process. */
export const SAT_ENV_VAR = "OP_SERVICE_ACCOUNT_TOKEN";
/** Linux secret-tool uses these fixed attribute names; the profile is the account. */
export const LINUX_SERVICE_ATTR = "mindbody-op-sat";

export interface ProfileConfig {
  profile: Profile;
  account: string;
  vault: string;
  /**
   * Default non-secret op:// reference file path for this profile. The launcher
   * accepts an explicit `MINDBODY_OP_REF_FILE` instead (see mcp-launch.ts).
   */
  refFile: string;
  /** Script the launcher runs for this profile. */
  entry: string;
  label: string;
}

/**
 * Pure profile mapping. `home` is injectable so tests never touch the real home dir.
 * The account and vault values are names, not credentials.
 */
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

/** A command to spawn. `input` is always delivered on stdin, never in `args`. */
export interface CommandSpec {
  command: string;
  args: string[];
  input?: string;
  /** Merged over the parent's environment; a key set to `undefined` is removed from the child. */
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

/**
 * Asynchronous runner: the child's stdin is written as a stream and the promise
 * settles on `close`. Bun's POSIX spawn hands the child a socket rather than a
 * FIFO, so a tool that insists on a real pipe (`op inject`) is fed through a
 * private file instead — see mcp-launch.ts. Here the stream serves the SAT
 * installers and the platform CLIs.
 */
export const defaultRunner: Runner = {
  run(spec) {
    return new Promise<CommandResult>((resolve, reject) => {
      const inherit = spec.stdio === "inherit";
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        // spawn drops keys whose value is undefined, so an override can unset an inherited variable.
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
      // `close`, not `exit`, so piped stdout and stderr are complete when the promise settles.
      child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));

      if (!inherit) {
        // A child that exits before reading stdin (refused token, bad usage) breaks the
        // pipe; that is the child's business, not a runner error.
        child.stdin?.on("error", () => {});
        child.stdin?.end(spec.input ?? "");
      }
    });
  },
};

/** Everything environment-dependent is injectable; the CLI uses the real values. */
export interface SatContext {
  runner: Runner;
  platform: NodeJS.Platform;
  home: string;
  localAppData: string;
  readStdin: () => Promise<string>;
}

function stripControlChars(value: string): string {
  return Array.from(value)
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("");
}

/** Masked line prompt; exported for the live E2E wrapper's manual fallback. */
export function askMasked(query: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    // Prompts and echoed asterisks go to stderr so a redirected stdout is a clean log.
    const stderr = process.stderr;
    const isWindows = process.platform === "win32";
    const eofChar = isWindows ? "\u001a" : "\u0004"; // Ctrl+Z on Windows, Ctrl+D on POSIX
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

      if (chunk === "\u0003") {
        cleanup();
        stderr.write("\n");
        process.exit(130);
      }

      if (chunk === "\b" || chunk === "\x7f") {
        if (password.length > 0) {
          password = password.slice(0, -1);
          // moveCursor/clearLine only exist on a TTY; stderr may be redirected.
          if (stderr.isTTY) {
            stderr.moveCursor(-1, 0);
            stderr.clearLine(1);
          }
        }
        return;
      }

      if (chunk.startsWith("\u001b")) return;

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

/**
 * macOS keychain write via Security.framework. `security add-generic-password -w`
 * (interactive prompt) truncates long tokens at 128 chars on macOS, so we read the
 * SAT through Bun's masked prompt and write it through SecItemAdd with the token on
 * stdin, never in argv.
 */
export const MACOS_INSTALL_SWIFT = [
  "import Foundation",
  "import Security",
  "let data = FileHandle.standardInput.readDataToEndOfFile()",
  "let pw = data.count > 0 && data.last == 0x0a ? Data(data.dropLast()) : data",
  "let service = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : \"\"",
  "let account = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : \"\"",
  "let label = CommandLine.arguments.count > 3 ? CommandLine.arguments[3] : \"\"",
  "let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]",
  "SecItemDelete(query as CFDictionary)",
  "var add = query",
  "add[kSecValueData as String] = pw",
  "add[kSecAttrLabel as String] = label",
  "let status = SecItemAdd(add as CFDictionary, nil)",
  "if status != errSecSuccess {",
  "  FileHandle.standardError.write(Data(\"SecItemAdd failed: \\(status)\\n\".utf8))",
  "  exit(1)",
  "}",
].join("\n");

/** Where one secret lives in each OS store. The SAT and the OAuth probe's token use separate slots. */
export interface SecretSlot {
  /** macOS keychain service name. */
  macService: string;
  /** macOS keychain account name. */
  macAccount: string;
  label: string;
  /** Linux secret-tool `service` and `account` attributes. */
  linuxService: string;
  linuxAccount: string;
  /** Windows: DPAPI-protected file under %LOCALAPPDATA%/<windowsDir>/<windowsFile>. */
  windowsDir: string;
  windowsFile: string;
}

export type SecretOperation = "read" | "install" | "delete";

/** The SAT's slot for a profile; unchanged from before slots existed. */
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

/**
 * Pure command builder for one slot of the OS store. The secret is absent from `args` on every
 * platform; where a tool needs it, it is placed on stdin via `input`.
 */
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
    // Piped on stdin to a Security.framework helper. Never in argv: the `security -w`
    // prompt truncated long secrets at 128 chars.
    return { command: "swift", args: ["-e", MACOS_INSTALL_SWIFT, slot.macService, slot.macAccount, slot.label], ...input };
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

/** The SAT's store command for a profile. */
export function storeCommandFor(
  operation: SatOperation,
  profile: Profile,
  ctx: Pick<SatContext, "platform" | "home" | "localAppData">,
  options: { input?: string } = {},
): CommandSpec {
  return secretStoreCommand(operation, satSlot(profile, ctx.home), ctx, options);
}

/** `op vault list --format=json` must show exactly the profile's vault. */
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
  // stdout/stderr are deliberately never included: either could carry a token.
  if (result.exitCode !== 0) {
    throw new Error(
      `Unable to read 1Password service account token (SAT) for ${profile} from the OS store`,
    );
  }
  const token = result.stdout.trim();
  // An empty token makes `op` fall back to the signed-in desktop session,
  // which may see the prod vault. Fail closed instead.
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
  // Read the SAT through the masked prompt, then pipe it to the platform store on
  // stdin. Never pass it in argv; the macOS `security -w` prompt truncated long
  // SATs at 128 chars.
  const input = (await ctx.readStdin()).trim();
  const result = await ctx.runner.run(
    storeCommandFor("install", profile, ctx, { input }),
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Unable to store the 1Password service account token (SAT) for ${profile} in the OS store`,
    );
  }
}

export interface DoctorStatus {
  satReadable: boolean;
  serviceAccount: boolean;
  expectedVault: boolean;
}

/** Statuses only: no token, no vault value, no `whoami` output is printed. */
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
