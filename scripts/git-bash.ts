import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

function bashInGitInstallOf(gitExeInCmdOrBinDir: string): string {
  const gitInstallRoot = dirname(dirname(gitExeInCmdOrBinDir));
  return join(gitInstallRoot, "bin", "bash.exe");
}

export function findGitBash(): string | undefined {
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
