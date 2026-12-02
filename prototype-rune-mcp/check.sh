#!/usr/bin/env bash
# Quality gates for the prototype-rune-mcp crate.
#
# STOLEN LIBERALLY from ../../scripts/check-gates.sh + docs/quality-gates.md
# (the MindbodyMCP gate runner). Same shape, scaled to one Rust crate:
#   - ONE runner; nothing duplicated between hook and CI.
#   - set -uo pipefail, deliberately NO set -e; capture tool exit codes.
#   - pass/fail collection; print FAILURES; RESULT; exit non-zero on any failure.
#   - FAIL CLOSED: a gate that cannot run fails; a missing sentinel fails.
#   - Gate order: secrets FIRST, before any build. Offline gates only here;
#     network-dependent auditing is a CI-only analog of `npm audit` (not wired).
#
# Mapping to the repo's numbered gates:
#   Gate 8  -> scripts/secret-scan.sh called VERBATIM (never copy the pattern)
#   Gate 3  -> cargo fmt --check + cargo clippy -D warnings   (was oxlint)
#   Gate 1  -> cargo test                                      (was bun test)
#   Gate 2  -> E2E sentinel derived from Gate 1 (app_exposes_mindbody_mcp_end_to_end)
#   Gate 6  -> rustc itself (cargo check/clippy/build type-check)
#   Gate 7  -> cargo build --release                           (was tsc build)
#   Gate 16-> rune check --pins-only                           (was sha256-pinned spec)
#   Gates 4/5/9/10/11: manual, same as upstream (tests non-trivial; docs sync;
#     review; tracker; spec alignment) — NOT runnable here.
#
# Usage: bash check.sh   (run under Git Bash on Windows, never WSL `bash`)
set -uo pipefail

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SELF/.." && pwd)"
cd "$SELF" || exit 1

LOG_DIR=$(mktemp -d)
trap 'rm -rf "$LOG_DIR"' EXIT

FAILURES=()
pass() { printf 'PASS   %s\n' "$1"; }
fail() { printf 'FAIL   %s\n' "$1"; FAILURES+=("$1"); }

# ── Gate 8 (FIRST, offline, fail-closed): no committed credentials ────────────
# Call the repo's single source of truth verbatim. Scope is src/ (our crate has
# no secrets; `target/` is generated and not a credential path, but the scan
# does not honour .gitignore, so scope it). Filenames only; never print values.
echo "=== Gate 8: secret scan (scripts/secret-scan.sh, verbatim) ==="
SCAN_LOG="$LOG_DIR/secret-scan.log"
if bash "$REPO_ROOT/scripts/secret-scan.sh" "$SELF/src" >"$SCAN_LOG" 2>&1; then
  sed 's/^/    /' "$SCAN_LOG"
  pass "Gate 8  secret scan"
else
  sed 's/^/    /' "$SCAN_LOG"
  fail "Gate 8  secret scan (see filenames; values never printed)"
fi

# ── Gate 3a: formatter ───────────────────────────────────────────────────────
echo
echo "=== Gate 3a: cargo fmt --check ==="
if cargo fmt --all --check; then
  pass "Gate 3a cargo fmt --check"
else
  fail "Gate 3a cargo fmt --check"
fi

# ── Gate 3: linter / static analysis, warnings are errors ─────────────────────
echo
echo "=== Gate 3: cargo clippy -D warnings ==="
if cargo clippy --all-targets -- -D warnings; then
  pass "Gate 3  cargo clippy -D warnings"
else
  fail "Gate 3  cargo clippy -D warnings"
fi

# ── Gate 1: all tests pass ───────────────────────────────────────────────────
echo
echo "=== Gate 1: cargo test ==="
TEST_LOG="$LOG_DIR/test.log"
cargo test >"$TEST_LOG" 2>&1
TEST_RC=$?
sed 's/^/    /' "$TEST_LOG"

if [ "$TEST_RC" -ne 0 ]; then
  fail "Gate 1  cargo test (exit $TEST_RC; a failure, or a crash after the last assertion)"
elif ! grep -qE 'test result: ok\.' "$TEST_LOG"; then
  # Fail closed: exit 0 but no `test result: ok` => nothing actually ran.
  fail "Gate 1  cargo test (exit 0 but no 'test result: ok' line; nothing ran)"
else
  pass "Gate 1  cargo test"
fi

# ── Gate 2 (DERIVED, fail-closed, sentinel — stolen from Gate 2) ─────────────
# The E2E test is inside `cargo test`, already subsumed by Gate 1; do NOT re-run
# it. Derive the verdict from Gate 1's log. `cargo test` prints test names only
# in verbose form, so we re-grep the captured log; missing sentinel => FAIL.
echo
echo "=== Gate 2: E2E acceptance (derived from Gate 1; not re-run) ==="
# Require the `name ... ok` line, not mere mention: a renamed, deleted, skipped,
# or failed E2E test cannot produce it. (cargo prints per-test `... ok` lines.)
if grep -qE 'app_exposes_mindbody_mcp_end_to_end \.\.\. ok' "$TEST_LOG"; then
  pass "Gate 2  E2E acceptance (app_exposes_mindbody_mcp_end_to_end ... ok; real child + proxy + MCP JSON-RPC)"
else
  fail "Gate 2  E2E acceptance did not pass (no 'app_exposes_mindbody_mcp_end_to_end ... ok' in Gate 1 log)"
fi

# ── Gate 7: build / compile succeeds ─────────────────────────────────────────
echo
echo "=== Gate 7: cargo build --release ==="
if cargo build --release; then
  pass "Gate 7  cargo build --release"
else
  fail "Gate 7  cargo build --release"
fi

# ── Gate 16 analog: pinned revision integrity (stolen from Rune itself) ──────
# Rune ships `rune check` = verify git/patch pins + cargo check. We ran cargo
# already; `--pins-only` re-validates that rune + [patch.crates-io] pin ONE rev.
echo
echo "=== Gate 16: rune check --pins-only (Rune rev pins) ==="
if command -v rune >/dev/null 2>&1; then
  RUNE_BIN="rune"
else
  RUNE_BIN="${CARGO_HOME:-$HOME/.cargo}/bin/rune"
fi
if "$RUNE_BIN" check --pins-only; then
  pass "Gate 16 rune check --pins-only"
else
  fail "Gate 16 rune check --pins-only"
fi

# ── Report ───────────────────────────────────────────────────────────────────
echo
echo "=== Summary ==="
if [ "${#FAILURES[@]}" -gt 0 ]; then
  echo "Failed gates:"
  for f in "${FAILURES[@]}"; do echo "  - $f"; done
  echo
  echo "RESULT: FAIL — fix the code, not the gate."
  exit 1
fi
echo "RESULT: PASS — all automated gates green."
exit 0
