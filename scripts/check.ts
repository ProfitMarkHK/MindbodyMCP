import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function bashInGitInstallOf(gitExeInCmdOrBinDir: string): string {
  const gitInstallRoot = dirname(dirname(gitExeInCmdOrBinDir));
  return join(gitInstallRoot, "bin", "bash.exe");
}

function findGitBash(): string | undefined {
  const env = process.env;
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")];
  for (const root of roots) {
    if (!root) continue;
    const candidate = join(root, "Git", "bin", "bash.exe");
    if (existsSync(candidate)) return candidate;
  }
  const where = spawnSync("where", ["git"], { encoding: "utf8" });
  const gitExes = where.status === 0 ? (where.stdout?.split(/\r?\n/).filter(Boolean) ?? []) : [];
  for (const gitExe of gitExes) {
    const candidate = bashInGitInstallOf(gitExe);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const bash = process.env.CHECK_BASH || (process.platform === "win32" ? findGitBash() : "bash");
if (!bash) {
  console.error(
    "check: Git Bash not found. Install Git for Windows, or set CHECK_BASH to a bash.exe " +
      "(not C:\\Windows\\System32\\bash.exe: that is WSL, which has no bun).",
  );
  process.exit(1);
}

const script = resolve(import.meta.dir, "check-gates.sh");
const result = spawnSync(bash, [script, ...process.argv.slice(2)], { stdio: "inherit" });
if (result.error) {
  console.error(`check: could not start ${bash}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
