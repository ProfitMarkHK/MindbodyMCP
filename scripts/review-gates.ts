import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";

export interface Violation {
  file: string;
  line: number;
  key: string;
  message: string;
}

export interface CheckOutput {
  violations: Violation[];
  summary?: string;
  notes: string[];
  noop?: string;
}

export interface Repo {
  root: string;
  files: string[];
  fileSet: Set<string>;
  dirSet: Set<string>;
  missing: string[];
  read(rel: string): string | null;
}

export interface CheckDef {
  id: string;
  title: string;
  run(repo: Repo): CheckOutput;
}

export interface BaselineEntry {
  gate: string;
  key: string;
  finding: string;
  reason: string;
}

export const BASELINE_PATH = "scripts/review-gates-baseline.json";

export const isEnvFile = (rel: string): boolean => /^\.env(\.|$)/.test(posix.basename(rel));
const isDoc = (rel: string): boolean => rel.endsWith(".md");
const isChangelog = (rel: string): boolean => rel === "CHANGELOG.md";
const isCodeThatDefinesNames = (rel: string): boolean => !isDoc(rel) && !isEnvFile(rel) && rel !== BASELINE_PATH;

export function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
}

function git(root: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: gitEnv(), maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new Error(`git ${args[0]} did not start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args[0]} exited ${r.status}`);
  return r.stdout;
}

function statOrNull(abs: string) {
  try {
    return statSync(abs);
  } catch {
    return null;
  }
}

function readText(abs: string): string | null {
  const buf = readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return null;
  return buf.toString("utf8");
}

export function openRepo(root: string): Repo {
  const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter(Boolean);
  const files: string[] = [];
  const missing: string[] = [];
  for (const rel of listed) {
    const st = statOrNull(join(root, rel));
    if (!st) missing.push(rel);
    else if (st.isFile()) files.push(rel);
  }
  files.sort();
  const dirSet = new Set<string>();
  for (const f of files) {
    let d = posix.dirname(f);
    while (d !== "." && !dirSet.has(d)) {
      dirSet.add(d);
      d = posix.dirname(d);
    }
  }
  return {
    root,
    files,
    fileSet: new Set(files),
    dirSet,
    missing,
    read(rel: string) {
      if (isEnvFile(rel)) throw new Error("refusing to read an .env file (design rule 4)");
      return readText(join(root, rel));
    },
  };
}

export type LineKind = "prose" | "code" | "fence";
export interface MdLine {
  n: number;
  text: string;
  kind: LineKind;
}

export function markdownLines(text: string): MdLine[] {
  let inFence = false;
  return text.split("\n").map((raw, i) => {
    const t = raw.replace(/\r$/, "");
    if (/^\s*(```|~~~)/.test(t)) {
      inFence = !inFence;
      return { n: i + 1, text: t, kind: "fence" };
    }
    return { n: i + 1, text: t, kind: inFence ? "code" : "prose" };
  });
}

const lineOf = (text: string, index: number): number => {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
};

function wordsOf(text: string): Set<string> {
  return new Set(text.match(/[A-Za-z0-9_]+/g) ?? []);
}

const CODE_DIRS = ["src", "scripts", "tests", ".github", "deploy", "config"];

function isShallow(root: string): boolean {
  return git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
}

const g1: CheckDef = {
  id: "G1",
  title: "removed-name sweep",
  run(repo) {
    if (isShallow(repo.root)) {
      throw new Error("shallow clone, so the deleted-file history is incomplete; run `git fetch --unshallow`");
    }
    const deleted = git(repo.root, ["log", "--diff-filter=D", "--name-only", "--format=", "--", ...CODE_DIRS]);
    const removed = [...new Set(deleted.split("\n").map((s) => s.trim()).filter(Boolean))]
      .filter((p) => !repo.fileSet.has(p))
      .sort();
    const removedDiff = git(repo.root, ["log", "-p", "--format=", "--", "src", "scripts", "tests"]);
    const removedNames = new Set<string>();
    for (const line of removedDiff.split("\n")) {
      if (!line.startsWith("-") || line.startsWith("---")) continue;
      for (const m of line.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) removedNames.add(m[0]);
    }
    const codeWords = new Set<string>();
    for (const f of repo.files) {
      if (!isCodeThatDefinesNames(f)) continue;
      const text = repo.read(f);
      if (text != null) for (const w of wordsOf(text)) codeWords.add(w);
    }
    for (const name of removedNames) if (!codeWords.has(name)) removed.push(name);

    const violations: Violation[] = [];
    const docs = repo.files.filter((f) => isDoc(f) && !isChangelog(f));
    for (const doc of docs) {
      const text = repo.read(doc);
      if (text == null) continue;
      for (const path of removed) {
        const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(?<![\\w./-])${escaped}(?![\\w/-])`, "g");
        for (const m of text.matchAll(re)) {
          const isPath = path.includes("/");
          violations.push({
            file: doc,
            line: lineOf(text, m.index ?? 0),
            key: `${isPath ? "removed-path" : "removed-name"}|${path}`,
            message: `refers to "${path}", which was removed from the code and is not in the tree`,
          });
        }
      }
    }
    return { violations, notes: [], summary: `${removed.length} removed name(s) looked up in ${docs.length} doc(s)` };
  },
};

const g2: CheckDef = {
  id: "G2",
  title: "path and link check, exact case",
  run(repo) {
    const violations: Violation[] = [];
    let linkCount = 0;
    for (const doc of repo.files.filter(isDoc)) {
      const text = repo.read(doc);
      if (text == null) continue;
      for (const line of markdownLines(text)) {
        if (line.kind !== "prose") continue;
        const stripped = line.text.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
        const targets: string[] = [];
        for (const m of stripped.matchAll(/\]\(\s*<?([^)\s>]+)>?/g)) targets.push(m[1]);
        const def = stripped.match(/^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)/);
        if (def) targets.push(def[1]);
        for (const raw of targets) {
          linkCount++;
          if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("#") || raw.startsWith("//")) continue;
          if (raw.includes("${") || raw.includes("{{")) continue;
          const pathPart = raw.split("#")[0].split("?")[0];
          if (pathPart === "") continue;
          let decoded = pathPart;
          try {
            decoded = decodeURIComponent(pathPart);
          } catch {
          }
          const base = decoded.startsWith("/") ? decoded.slice(1) : posix.join(posix.dirname(doc), decoded);
          const norm = posix.normalize(base).replace(/\/+$/, "");
          if (norm === ".." || norm.startsWith("../")) {
            violations.push({ file: doc, line: line.n, key: `link|${doc}|${raw}`, message: `link "${raw}" leaves the repository` });
            continue;
          }
          if (norm === "." || norm === "" || repo.fileSet.has(norm) || repo.dirSet.has(norm)) continue;
          violations.push({
            file: doc,
            line: line.n,
            key: `link|${doc}|${raw}`,
            message: `link "${raw}" does not resolve to a file or directory with exactly that case`,
          });
        }
      }
    }
    return {
      violations,
      summary: `${repo.files.filter(isDoc).length} markdown file(s), ${linkCount} link target(s)`,
      notes: ["anchors (#heading) and HTML href/src are not checked (no anchor index in Phase 1)"],
    };
  },
};

const g3: CheckDef = {
  id: "G3",
  title: "documented-name sync",
  run(repo) {
    const violations: Violation[] = [];
    const codeFiles = repo.files.filter(isCodeThatDefinesNames);
    const codeWords = new Set<string>();
    const codeFlags = new Set<string>();
    const srcTexts: { file: string; text: string }[] = [];
    for (const f of codeFiles) {
      const text = repo.read(f);
      if (text == null) continue;
      for (const w of wordsOf(text)) codeWords.add(w);
      for (const m of text.matchAll(/--[a-z][a-z0-9-]*/g)) codeFlags.add(m[0]);
      if (f.startsWith("src/")) srcTexts.push({ file: f, text });
    }
    const docs = repo.files.filter((f) => isDoc(f) && !isChangelog(f));
    const docWords = new Set<string>();
    const pkg = JSON.parse(repo.read("package.json") ?? "{}") as { scripts?: Record<string, string> };
    const scriptNames = new Set(Object.keys(pkg.scripts ?? {}));

    for (const doc of docs) {
      const text = repo.read(doc);
      if (text == null) continue;
      for (const w of wordsOf(text)) docWords.add(w);
      for (const line of markdownLines(text)) {
        if (line.kind === "fence") continue;
        if (line.kind === "prose") {
          for (const m of line.text.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g)) {
            if (!codeWords.has(m[1])) {
              violations.push({ file: doc, line: line.n, key: `doc-name|${m[1]}`, message: `names "${m[1]}", which does not appear in any code file` });
            }
          }
        }
        const entry = line.text.search(/bun run\b|bun (?:scripts|src|tests)\/|node dist\/|bash scripts\/|\.\/scripts\//);
        if (entry >= 0) {
          const tail = line.text.slice(entry).replace(/^(bun(?: run)?)(?:\s+--[a-z][a-z0-9-]*)*/, "$1");
          for (const m of tail.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)) {
            if (!codeFlags.has(m[0])) {
              violations.push({ file: doc, line: line.n, key: `doc-flag|${m[0]}`, message: `documents flag "${m[0]}" on a project command, which does not appear in code` });
            }
          }
        }
        for (const m of line.text.matchAll(/\b(?:bun|npm) run ([A-Za-z][\w:-]*)(\.|\/)?/g)) {
          if (m[2] || m[1].endsWith(":")) continue;
          if (!scriptNames.has(m[1])) {
            violations.push({ file: doc, line: line.n, key: `doc-script|${m[1]}`, message: `runs "${m[1]}", which is not a package.json script` });
          }
        }
      }
    }

    for (const { file, text } of srcTexts) {
      for (const m of text.matchAll(/\b(?:MINDBODY|MCP|CF_ACCESS)_[A-Z0-9_]*[A-Z0-9]\b/g)) {
        if (!docWords.has(m[0])) {
          violations.push({ file, line: lineOf(text, m.index ?? 0), key: `code-doc|${m[0]}`, message: `reads "${m[0]}", which no doc names` });
        }
      }
    }

    return {
      violations,
      summary: `${docs.length} doc(s), ${codeFiles.length} code file(s), ${srcTexts.length} src file(s), ${scriptNames.size} package script(s)`,
      notes: ["exit-code contracts are not checked in Phase 1 (finding 39 stays a judgement item)"],
    };
  },
};

const OXLINT_CONFIG = ".oxlintrc.json";
const LINT_FIXTURES = "tests/fixtures/lint";
const OXLINT_JS = join(import.meta.dir, "..", "node_modules", "oxlint", "bin", "oxlint");
const RULE_OFF: unknown[] = ["off", "allow", 0, false, null];

function oxlintCode(rule: string): string {
  const m = rule.match(/^([^/]+)\/(.+)$/);
  return m ? `${m[1]}(${m[2]})` : `eslint(${rule})`;
}

function runOxlint(scratch: string, rel: string): { status: number; codes: string[] } {
  const r = spawnSync(process.execPath, [OXLINT_JS, "--config", OXLINT_CONFIG, "--format=json", "--deny-warnings", rel], {
    cwd: scratch,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new Error(`oxlint did not start: ${r.error.message}`);
  let out: { diagnostics?: { code?: string }[]; number_of_files?: number };
  try {
    out = JSON.parse(r.stdout) as typeof out;
  } catch {
    throw new Error(`oxlint printed no JSON for ${rel} (exit ${r.status})`);
  }
  if (out.number_of_files === 0) throw new Error(`oxlint linted no file in ${rel}`);
  return { status: r.status ?? 1, codes: (out.diagnostics ?? []).map((d) => d.code ?? "") };
}

const g12: CheckDef = {
  id: "G12",
  title: "lint-rule coverage",
  run(repo) {
    const configs = repo.files.filter((f) => /(^|\/)(\.oxlintrc(\.json|\.jsonc)?|oxlint(\.config)?\.(json|jsonc|ts|js|mjs|cjs))$/.test(f));
    const pkg = JSON.parse(repo.read("package.json") ?? "{}") as { scripts?: Record<string, string>; oxlint?: unknown };
    const lint = pkg.scripts?.lint ?? "";
    const custom = configs.length > 0 || pkg.oxlint !== undefined || /\s(-c|--config)\b/.test(lint);
    if (!custom) {
      return {
        violations: [],
        notes: [],
        noop:
          "no custom lint rules: no oxlint config file and no oxlint key in package.json. `bun run lint` runs oxlint's default rules, so finding 93's patterns (a dynamic import of an HTTP client, fetch used as a value, node:https) are not caught by lint. See docs/quality-gates.md",
      };
    }
    const other = [
      ...configs.filter((f) => f !== OXLINT_CONFIG),
      ...(pkg.oxlint !== undefined || /\s(-c|--config)\b/.test(lint) ? ["package.json"] : []),
    ];
    if (other.length > 0 || !configs.includes(OXLINT_CONFIG)) {
      throw new Error(`the fixture check reads only ${OXLINT_CONFIG}; other lint setup found: ${other.join(", ") || `no ${OXLINT_CONFIG}`}`);
    }
    const text = repo.read(OXLINT_CONFIG);
    if (text === null) throw new Error(`${OXLINT_CONFIG} is binary, so its rules cannot be read`);
    const cfg = JSON.parse(text) as {
      rules?: Record<string, unknown>;
      categories?: unknown;
      overrides?: Array<{ rules?: Record<string, unknown> }>;
    };
    if (cfg.categories !== undefined) {
      throw new Error(`${OXLINT_CONFIG} sets categories, which turn on rules the fixture check does not list`);
    }
    const baseRules = new Set(Object.keys(cfg.rules ?? {}));
    const overrideOnly = [
      ...new Set(
        (cfg.overrides ?? []).flatMap((override) => Object.keys(override.rules ?? {})).filter((rule) => !baseRules.has(rule))
      ),
    ].sort();
    if (overrideOnly.length > 0) {
      throw new Error(
        `${OXLINT_CONFIG} overrides enable rules the fixture check does not list: ${overrideOnly.join(", ")}`
      );
    }
    const rules = Object.entries(cfg.rules ?? {})
      .filter(([, v]) => !RULE_OFF.includes(Array.isArray(v) ? v[0] : v))
      .map(([name]) => name)
      .sort();
    if (rules.length === 0) {
      return { violations: [], notes: [], noop: `no rule is enabled in ${OXLINT_CONFIG}, so there is no fixture to check` };
    }

    const violations: Violation[] = [];
    const scratch = mkdtempSync(join(tmpdir(), "review-gates-lint-"));
    try {
      copyFileSync(join(repo.root, OXLINT_CONFIG), join(scratch, OXLINT_CONFIG));
      for (const rule of rules) {
        const slug = rule.replace("/", "-");
        const code = oxlintCode(rule);
        for (const kind of ["bad", "good"] as const) {
          const dir = `${LINT_FIXTURES}/${slug}/${kind}`;
          if (!repo.dirSet.has(dir)) {
            violations.push({ file: dir, line: 0, key: `fixture-missing|${rule}|${kind}`, message: `fixture directory is missing for rule "${rule}"` });
            continue;
          }
          const rel = posix.join("run", slug, kind);
          for (const f of repo.files.filter((x) => x.startsWith(`${dir}/`))) {
            const to = join(scratch, rel, f.slice(dir.length + 1));
            mkdirSync(dirname(to), { recursive: true });
            copyFileSync(join(repo.root, f), to);
          }
          const { status, codes } = runOxlint(scratch, rel);
          const seen = [...new Set(codes)].join(", ");
          if (kind === "bad" && !codes.includes(code)) {
            violations.push({ file: dir, line: 0, key: `fixture-bad|${rule}`, message: `bad fixture does not fail with "${code}" (oxlint reported ${seen || "nothing"})` });
          }
          if (kind === "good" && status !== 0) {
            violations.push({ file: dir, line: 0, key: `fixture-good|${rule}`, message: `good fixture fails under the repo config (${seen || `exit ${status}`})` });
          }
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return {
      violations,
      notes: [],
      summary: `${rules.length} enabled rule(s) in ${OXLINT_CONFIG}, each with a bad/ and a good/ fixture`,
    };
  },
};

function neighbour(lines: string[], start: number, step: number): string | undefined {
  for (let i = start; i >= 0 && i < lines.length; i += step) {
    const text = lines[i].trim();
    if (text === "" || text.startsWith("//") || text.startsWith("*") || text.startsWith("/*")) continue;
    return text;
  }
  return undefined;
}

function barePromiseLines(lines: string[]): number[] {
  const hits: number[] = [];
  lines.forEach((line, i) => {
    if (!/^\s*(?:fetchAllPages|mindbodyClient\.[A-Za-z_$][\w$]*|client\.[A-Za-z_$][\w$]*)\s*\(/.test(line)) return;
    if (/\.(?:catch|then|finally)\s*\(/.test(line)) return;
    const before = neighbour(lines, i - 1, -1);
    if (before !== undefined && /(?:[=([,:?]|&&|\|\||\?\?|=>|\.|\breturn|\bawait|\byield)\s*$/.test(before)) return;
    const after = neighbour(lines, i + 1, 1);
    if (after !== undefined && after.startsWith(".")) return;
    hits.push(i + 1);
  });
  return hits;
}

const g14: CheckDef = {
  id: "G14",
  title: "ignored-result lint",
  run(repo) {
    const violations: Violation[] = [];
    for (const f of repo.files.filter((x) => /^scripts\/[^/]+\.sh$/.test(x))) {
      const text = repo.read(f);
      if (text == null) continue;
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (!/\|\|\s*(?:true|:)(?![\w])/.test(line)) return;
        violations.push({
          file: f,
          line: i + 1,
          key: `shell-ignored|${f}`,
          message: "`|| true` discards a failure (handle it explicitly: capture the status and test it, or assign a fallback value)",
        });
      });
    }
    for (const f of repo.files.filter((x) => /^scripts\/[^/]+\.ts$/.test(x))) {
      const text = repo.read(f);
      if (text == null) continue;
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (/^\s*(?:await\s+)?spawnSync\s*\(/.test(line)) {
          violations.push({ file: f, line: i + 1, key: `ts-discarded|${f}`, message: "spawnSync result is discarded, so its exit status is never checked" });
        }
      });
      for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?spawnSync\s*\(/g)) {
        const name = m[1].replace(/\$/g, "\\$");
        if (!new RegExp(`\\b${name}\\s*(?:\\?\\.|\\.)\\s*(?:status|signal|error|exitCode)\\b`).test(text)) {
          violations.push({ file: f, line: lineOf(text, m.index ?? 0), key: `ts-unchecked|${f}|${m[1]}`, message: `spawnSync result "${m[1]}" is never checked for status, signal or error` });
        }
      }
      if (!/LASTEXITCODE/.test(text)) {
        lines.forEach((line, i) => {
          if (/\b(?:icacls|takeown|attrib|robocopy|schtasks|taskkill)\b[^"'`]*\|\s*Out-Null/i.test(line)) {
            violations.push({ file: f, line: i + 1, key: `ps-discarded|${f}`, message: "a PowerShell native command is piped to Out-Null and its $LASTEXITCODE is never checked" });
          }
        });
      }
    }
    for (const f of repo.files.filter((x) => /^src\/.+\.ts$/.test(x))) {
      const text = repo.read(f);
      if (text == null) continue;
      for (const line of barePromiseLines(text.split("\n"))) {
        violations.push({
          file: f,
          line,
          key: `src-floating|${f}|${line}`,
          message: "a promise-returning call is a bare statement, so a rejection is unhandled (await it, return it, or mark the discard with void)",
        });
      }
    }
    return {
      violations,
      summary: `${repo.files.filter((x) => /^scripts\/[^/]+\.sh$/.test(x)).length} shell and ${repo.files.filter((x) => /^scripts\/[^/]+\.ts$/.test(x)).length} TypeScript script(s), ${repo.files.filter((x) => /^src\/.+\.ts$/.test(x)).length} source file(s)`,
      notes: [
        "spawn (asynchronous) results are not checked (Phase 1 covers spawnSync and PowerShell natives)",
        "in src/, only bare `client.*`, `mindbodyClient.*` and `fetchAllPages(...)` statements are checked; other promise-returning calls are not detected",
      ],
    };
  },
};

const PLACEHOLDER = /your|example|sample|placeholder|changeme|redact|dummy|replace|insert|\bhere\b|xxx|\*\*\*|\.\.\.|[<>${}]|op:\/\//i;
const looksLiteral = (value: string): boolean => value.length >= 8 && !PLACEHOLDER.test(value);

function secretAssignments(segment: string): { key: string; literal: boolean }[] {
  const out: { key: string; literal: boolean }[] = [];
  const assign = /(?<![A-Za-z0-9_])([A-Z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|ACCESS_KEY)[A-Z0-9_]*)\s*[:=]\s*(["']?)([^\s"'`,;)]+)/g;
  const flag = /--(token|password|passwd|secret|api-?key)(?:=|\s+)(["']?)([^\s"'`,;)]+)/gi;
  const bearer = /\bBearer\s+([^\s"'`,;)]+)/g;
  for (const m of segment.matchAll(assign)) out.push({ key: m[1], literal: looksLiteral(m[3]) });
  for (const m of segment.matchAll(flag)) out.push({ key: `--${m[1].toLowerCase()}`, literal: looksLiteral(m[3]) });
  for (const m of segment.matchAll(bearer)) out.push({ key: "Bearer", literal: looksLiteral(m[1]) });
  return out;
}

const g17: CheckDef = {
  id: "G17",
  title: "secret-in-docs lint",
  run(repo) {
    const violations: Violation[] = [];
    for (const doc of repo.files.filter(isDoc)) {
      const text = repo.read(doc);
      if (text == null) continue;
      for (const line of markdownLines(text)) {
        if (line.kind === "fence") continue;
        const segments = line.kind === "code" ? [line.text] : [...line.text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        for (const seg of segments) {
          for (const hit of secretAssignments(seg)) {
            if (!hit.literal) continue;
            violations.push({
              file: doc,
              line: line.n,
              key: `doc-secret|${hit.key}`,
              message: `gives "${hit.key}" a literal value on a command line; use a placeholder or an op:// reference (value not printed)`,
            });
          }
        }
      }
    }
    return { violations, notes: [], summary: `${repo.files.filter(isDoc).length} markdown file(s) scanned for command lines` };
  },
};

const SECRET_SCAN = /[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|ACCESS_KEY)[A-Z0-9_]*\s*[:=]\s*["'][^"']{8,}["']|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const SCAN_EXCLUDED = /(\.md$)|(\.example(\.|$))|(^|\/)(bun\.lock|package-lock\.json)$/;

const g21: CheckDef = {
  id: "G21",
  title: "workspace secret scan",
  run(repo) {
    const violations: Violation[] = [];
    for (const f of repo.files) {
      if (isEnvFile(f)) {
        if (posix.basename(f) !== ".env.example") {
          violations.push({ file: f, line: 0, key: `env-file|${f}`, message: "credential-style env file is in the workspace and not ignored (name only, not read)" });
        }
        continue;
      }
      if (SCAN_EXCLUDED.test(f)) continue;
      const text = repo.read(f);
      if (text == null) continue;
      text.split("\n").forEach((line, i) => {
        if (SECRET_SCAN.test(line)) {
          violations.push({ file: f, line: i + 1, key: `secret|${f}`, message: "a key-shaped assignment carries a quoted value (value not printed)" });
        }
      });
    }
    return {
      violations,
      summary: `${repo.files.filter((f) => !isEnvFile(f) && !SCAN_EXCLUDED.test(f)).length} file(s) scanned`,
      notes: ["markdown is not scanned here, as in Gate 8; G17 checks command lines in markdown"],
    };
  },
};

export interface PackInput {
  pkg: Record<string, unknown>;
  packed: string[];
  workspace: string[];
  distFiles: string[];
  head(rel: string): string | null;
}

const escapeRe = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      re += ".*";
      i += 1;
    } else if (glob[i] === "*") re += "[^/]*";
    else if (glob[i] === "?") re += "[^/]";
    else re += escapeRe(glob[i]);
  }
  return new RegExp(`^${re}$`);
}

const normalizeTarget = (p: string): string => posix.normalize(p.replace(/^\.\//, ""));

export function evaluatePackaging(input: PackInput): CheckOutput {
  const violations: Violation[] = [];
  const notes: string[] = [];
  const packed = new Set(input.packed);
  const distPresent = input.distFiles.length > 0;

  if (!Array.isArray(input.pkg.files)) {
    notes.push("files: no files field, so every non-ignored file is packed; the exact-case entry check does not apply");
  }
  for (const raw of (Array.isArray(input.pkg.files) ? input.pkg.files : []) as string[]) {
    const entry = raw.replace(/^\.\//, "").replace(/\/$/, "");
    const isDist = entry === "dist" || entry.startsWith("dist/");
    if (isDist && !distPresent) {
      notes.push(`files "${raw}": dist/ is not built yet, so this entry is checked after Gate 7`);
      continue;
    }
    const candidates = isDist ? input.distFiles : input.workspace;
    const re = globToRegExp(entry);
    const hit = candidates.some((f) => re.test(f) || f.startsWith(`${entry}/`));
    if (!hit) {
      violations.push({
        file: "package.json",
        line: 0,
        key: `files|${raw}`,
        message: `files entry "${raw}" matches no file with exactly that case in the workspace`,
      });
    }
  }

  const bin = pkgBin(input.pkg);
  for (const [name, target] of Object.entries(bin)) {
    const rel = normalizeTarget(target);
    if (!packed.has(rel)) {
      violations.push({ file: "package.json", line: 0, key: `bin|${name}`, message: `bin "${name}" points at "${target}", which is not in the npm pack list` });
      continue;
    }
    const first = input.head(rel);
    if (first === null) {
      violations.push({ file: rel, line: 1, key: `bin-unreadable|${rel}`, message: `bin "${name}" target could not be read` });
    } else if (!first.startsWith("#!")) {
      violations.push({ file: rel, line: 1, key: `bin-shebang|${rel}`, message: `bin "${name}" target has no shebang line` });
    } else if (rel.endsWith(".ts") && !/\bbun\b/.test(first)) {
      violations.push({ file: rel, line: 1, key: `bin-shebang|${rel}`, message: `bin "${name}" target is TypeScript, so its shebang must name bun` });
    }
  }

  for (const [field, target] of entryTargets(input.pkg)) {
    const rel = normalizeTarget(target);
    if (rel === "dist" || rel.startsWith("dist/")) {
      if (!distPresent) {
        notes.push(`${field} "${target}": dist/ is not built yet, so this target is checked after Gate 7`);
        continue;
      }
    }
    if (!packed.has(rel)) {
      violations.push({ file: "package.json", line: 0, key: `entry|${field}`, message: `${field} "${target}" is not in the npm pack list` });
    }
  }

  return { violations, notes };
}

function pkgBin(pkg: Record<string, unknown>): Record<string, string> {
  if (typeof pkg.bin === "string") return { [String(pkg.name)]: pkg.bin };
  if (pkg.bin && typeof pkg.bin === "object") return pkg.bin as Record<string, string>;
  return {};
}

function entryTargets(pkg: Record<string, unknown>): [string, string][] {
  const out: [string, string][] = [];
  if (typeof pkg.main === "string") out.push(["main", pkg.main]);
  if (typeof pkg.types === "string") out.push(["types", pkg.types]);
  const exp = pkg.exports;
  if (typeof exp === "string") out.push(["exports", exp]);
  else if (exp && typeof exp === "object" && typeof (exp as Record<string, unknown>)["."] === "string") {
    out.push(["exports[.]", (exp as Record<string, string>)["."]]);
  }
  return out;
}

function npmPackPaths(root: string): string[] {
  const r = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) throw new Error(`npm pack --dry-run failed (${r.error ? r.error.message : `exit ${r.status}`})`);
  const parsed = JSON.parse(r.stdout) as unknown;
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed as object)[0];
  const files = (entry as { files?: { path: string }[] } | undefined)?.files;
  if (!Array.isArray(files)) throw new Error("npm pack output had no file list");
  return files.map((f) => f.path);
}

function distFilesOnDisk(root: string): string[] {
  const dist = join(root, "dist");
  if (!statOrNull(dist)) return [];
  return readdirSync(dist, { recursive: true })
    .map((p) => `dist/${String(p).split("\\").join("/")}`)
    .filter((rel) => statOrNull(join(root, rel))?.isFile());
}

const g22: CheckDef = {
  id: "G22",
  title: "release and packaging smoke",
  run(repo) {
    const pkg = JSON.parse(repo.read("package.json") ?? "{}") as Record<string, unknown>;
    const packed = npmPackPaths(repo.root);
    const out = evaluatePackaging({
      pkg,
      packed,
      workspace: repo.files,
      distFiles: distFilesOnDisk(repo.root),
      head: (rel) => {
        const text = repo.read(rel);
        return text === null ? null : (text.split("\n")[0] ?? "");
      },
    });
    out.summary = `${packed.length} file(s) in the npm pack list`;
    out.notes.push(
      "dependency audit: NO-OP here, because `npm audit` needs the registry. CI runs `npm audit --audit-level=moderate` in its Security Scan job (.github/workflows/ci.yml)",
    );
    return out;
  },
};

export const CHECKS: Record<string, CheckDef> = {
  G1: g1,
  G2: g2,
  G3: g3,
  G12: g12,
  G14: g14,
  G17: g17,
  G21: g21,
  G22: g22,
};

const ORDER = Object.keys(CHECKS).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

export function applyBaseline(gate: string, violations: Violation[], entries: BaselineEntry[]) {
  const mine = entries.filter((e) => e.gate === gate);
  const fresh: Violation[] = [];
  const baselined: { v: Violation; entry: BaselineEntry }[] = [];
  const used = new Set<BaselineEntry>();
  for (const v of violations) {
    const entry = mine.find((e) => e.key === v.key);
    if (entry) {
      baselined.push({ v, entry });
      used.add(entry);
    } else fresh.push(v);
  }
  const stale = mine.filter((e) => !used.has(e));
  return { fresh, baselined, stale };
}

export function validateBaseline(entries: unknown): { entries: BaselineEntry[]; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(entries)) return { entries: [], errors: [`${BASELINE_PATH} must hold an "entries" array`] };
  const good: BaselineEntry[] = [];
  entries.forEach((e, i) => {
    const r = e as Partial<BaselineEntry>;
    if (!r || typeof r.gate !== "string" || !CHECKS[r.gate]) errors.push(`baseline entry ${i}: unknown gate`);
    else if (!r.key || !r.finding || !r.reason) errors.push(`baseline entry ${i} (${r.gate}): key, finding and reason are all required`);
    else good.push(r as BaselineEntry);
  });
  return { entries: good, errors };
}

export interface RunResult {
  lines: string[];
  exitCode: number;
  counts: { checks: number; noop: number; failed: number; baselined: number; fresh: number };
}

export function runChecks(root: string, entries?: BaselineEntry[]): RunResult {
  const lines: string[] = [];
  const counts = { checks: 0, noop: 0, failed: 0, baselined: 0, fresh: 0 };
  let repo: Repo | null = null;
  let repoError: string | null = null;
  try {
    repo = openRepo(root);
    const skipped = repo.missing.length ? ` (${repo.missing.length} tracked path(s) missing from disk, listed not read)` : "";
    lines.push(`review gates: workspace has ${repo.files.length} file(s)${skipped}`);
  } catch (e) {
    repoError = (e as Error).message;
  }

  let baselineEntries = entries;
  if (baselineEntries === undefined) {
    try {
      const raw = JSON.parse(readFileSync(join(root, BASELINE_PATH), "utf8")) as { entries?: unknown };
      const checked = validateBaseline(raw.entries);
      baselineEntries = checked.entries;
      for (const err of checked.errors) lines.push(`review gates: FAIL ${err}`);
      if (checked.errors.length) counts.failed += checked.errors.length;
    } catch (e) {
      lines.push(`review gates: FAIL could not read ${BASELINE_PATH}: ${(e as Error).message}`);
      counts.failed++;
      baselineEntries = [];
    }
  }

  for (const id of ORDER) {
    const check = CHECKS[id];
    counts.checks++;
    const label = `review gate ${id} ${check.title}`;
    if (!repo) {
      lines.push(`${label}: FAIL could not run: ${repoError}`);
      counts.failed++;
      continue;
    }
    let out: CheckOutput;
    try {
      out = check.run(repo);
    } catch (e) {
      lines.push(`${label}: FAIL could not run: ${(e as Error).message}`);
      counts.failed++;
      continue;
    }
    if (out.noop) {
      lines.push(`${label}: NO-OP (${out.noop})`);
      counts.noop++;
      continue;
    }
    const { fresh, baselined, stale } = applyBaseline(id, out.violations, baselineEntries);
    const failing = fresh.length > 0 || stale.length > 0;
    const covered = out.summary ? `; ${out.summary}` : "";
    lines.push(`${label}: ${failing ? "FAIL" : "PASS"} (${fresh.length} new, ${baselined.length} baselined${covered})`);
    for (const v of fresh) lines.push(`  review gate ${id} ${v.file}${v.line ? `:${v.line}` : ""}: ${v.message}`);
    for (const { v, entry } of baselined) {
      lines.push(`  review gate ${id} baselined ${v.file}${v.line ? `:${v.line}` : ""}: finding ${entry.finding}, ${entry.reason}`);
    }
    for (const e of stale) {
      lines.push(`  review gate ${id} stale baseline entry "${e.key}" (finding ${e.finding}): no such violation now; delete the entry`);
    }
    for (const note of out.notes) lines.push(`  review gate ${id} NO-OP ${note}`);
    counts.fresh += fresh.length;
    counts.baselined += baselined.length;
    if (failing) counts.failed++;
  }

  const exitCode = counts.failed > 0 ? 1 : 0;
  lines.push(
    `review gates: ${counts.checks} checks, ${counts.noop} NO-OP, ${counts.fresh} new violation(s), ${counts.baselined} baselined, ${counts.failed} failing: ${exitCode === 0 ? "PASS" : "FAIL"}`,
  );
  return { lines, exitCode, counts };
}

if (import.meta.main) {
  const result = runChecks(resolve(import.meta.dir, ".."));
  for (const line of result.lines) console.log(line);
  process.exit(result.exitCode);
}
