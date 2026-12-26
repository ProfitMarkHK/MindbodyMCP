import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { findGitBash } from "./git-bash.ts";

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
