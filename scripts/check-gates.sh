#!/usr/bin/env bash

set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

stop_hook_already_ran() {
  [ "${QUALITY_GATES_RESPECT_STOP_HOOK:-0}" = "1" ] && [ "${STOP_HOOK_ACTIVE:-false}" = "true" ]
}

if stop_hook_already_ran; then
  echo "SKIP  gates already ran on this stop (STOP_HOOK_ACTIVE=true). Verify manually before pushing."
  exit 0
fi

LOG_DIR=$(mktemp -d)
trap 'rm -rf "$LOG_DIR"' EXIT

FAILURES=()

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

pass() { printf 'PASS   %s\n' "$1"; }
fail() { printf 'FAIL   %s\n' "$1"; FAILURES+=("$1"); }

echo
echo "=== Gate 8: secret scan (scripts/secret-scan.sh) + staged .env guard ==="
SCAN_LOG="$LOG_DIR/secret-scan.log"
if bash scripts/secret-scan.sh . >"$SCAN_LOG" 2>&1; then
  sed 's/^/    /' "$SCAN_LOG"
  SCAN_SCOPE=$(git ls-files | wc -l | tr -d ' ')
  pass "Gate 8  secret scan  (no match across ${SCAN_SCOPE} tracked path(s) in scope)"
else
  sed 's/^/    /' "$SCAN_LOG"
  fail "Gate 8  secret scan  (see the filenames above; values are never printed)"
fi

# grep exits 1 when no staged file matches, which is the normal case, so ignoring its status is correct here.
STAGED_ENV=$(git diff --cached --name-only | grep -E '(^|/)\.env($|\.)' | grep -vE '(^|/)\.env\.example$' || true)
if [ -n "$STAGED_ENV" ]; then
  STAGED_COUNT=$(printf '%s\n' "$STAGED_ENV" | grep -c .)
  printf '%s\n' "$STAGED_ENV" | sed 's/^/    staged: /'
  fail "Gate 8  staged .env guard  (${STAGED_COUNT} gitignored credential file(s) staged; .gitignore does not stop git add -f)"
else
  pass "Gate 8  staged .env guard  (no .env* file staged; .env.example allowed)"
fi

echo
echo "=== Gate 16: OpenAPI spec integrity (sha256 of docs/openapi.json vs docs/openapi.lock) ==="
SPEC_JSON="docs/openapi.json"
SPEC_LOCK="docs/openapi.lock"
SPEC_HEX='^[0-9a-f]{64}$'

if [ ! -f "$SPEC_JSON" ]; then
  fail "Gate 16 OpenAPI spec integrity could not run: ${SPEC_JSON} is missing (run: bun run spec:update)"
elif [ ! -f "$SPEC_LOCK" ]; then
  fail "Gate 16 OpenAPI spec integrity could not run: ${SPEC_LOCK} is missing (run: bun run spec:update)"
elif ! command -v shasum >/dev/null 2>&1 && ! command -v sha256sum >/dev/null 2>&1; then
  fail "Gate 16 OpenAPI spec integrity could not run: no sha256 tool found (neither shasum nor sha256sum is on PATH)"
else
  SPEC_ACTUAL=$(sha256_of "$SPEC_JSON")
  SPEC_PINNED=$(head -n 1 "$SPEC_LOCK" | tr -d '[:space:]')

  if ! printf '%s' "$SPEC_ACTUAL" | grep -qE "$SPEC_HEX"; then
    fail "Gate 16 OpenAPI spec integrity could not run: hashing ${SPEC_JSON} did not yield 64 lowercase hex digits (got '${SPEC_ACTUAL}')"
  elif ! printf '%s' "$SPEC_PINNED" | grep -qE "$SPEC_HEX"; then
    fail "Gate 16 OpenAPI spec integrity (${SPEC_LOCK} does not hold one SHA-256; found '${SPEC_PINNED}'; run: bun run spec:update)"
  elif [ "$SPEC_ACTUAL" != "$SPEC_PINNED" ]; then
    fail "Gate 16 OpenAPI spec integrity  (${SPEC_JSON} is ${SPEC_ACTUAL} but ${SPEC_LOCK} pins ${SPEC_PINNED} — spec and lock have drifted apart; run: bun run spec:update)"
  else
    pass "Gate 16 OpenAPI spec integrity (sha256 ${SPEC_ACTUAL} matches ${SPEC_LOCK}; offline)"
  fi
fi

echo
echo "=== Review gates (Phase 1): bun scripts/review-gates.ts ==="
if bun scripts/review-gates.ts; then
  pass "review gates Phase 1  (see the review gate lines above; NO-OPs are listed there and in the docs)"
else
  fail "review gates Phase 1  (see the review gate lines above)"
fi

echo "=== Gate 1: bun test ==="
TEST_LOG="$LOG_DIR/test.log"
bun test ./tests >"$TEST_LOG" 2>&1
TEST_RC=$?
sed 's/^/    /' "$TEST_LOG"

TEST_FAILS=$(grep -Eo '^[[:space:]]*[0-9]+[[:space:]]+fail' "$TEST_LOG" | grep -Eo '[0-9]+' | tail -1)
TEST_PASSES=$(grep -Eo '^[[:space:]]*[0-9]+[[:space:]]+pass' "$TEST_LOG" | grep -Eo '[0-9]+' | tail -1)
TEST_FAILS=${TEST_FAILS:-0}
TEST_PASSES=${TEST_PASSES:-0}

if [ "$TEST_FAILS" -gt 0 ]; then
  fail "Gate 1  bun test  (${TEST_FAILS} failing, ${TEST_PASSES} passing)"
elif [ "$TEST_RC" -ne 0 ]; then
  fail "Gate 1  bun test  (0 failing, ${TEST_PASSES} passing; exit ${TEST_RC} with no test failure — most likely a bunfig.toml coverageThreshold breach; see Gate 1 in docs/quality-gates.md)"
else
  pass "Gate 1  bun test  (${TEST_PASSES} passing)"
fi

echo
echo "=== Gate 2: end-to-end acceptance suite (derived from Gate 1's bun test run) ==="
E2E_RESULT=$(grep -E '^GATE2_E2E_RESULT tests=[0-9]+ failures=[0-9]+$' "$TEST_LOG" | tail -1)

if [ -z "$E2E_RESULT" ]; then
  fail "Gate 2  E2E acceptance suite did not run (no GATE2_E2E_RESULT from tests/e2e-mcp-server.test.ts)"
else
  E2E_TESTS=$(printf '%s\n' "$E2E_RESULT" | sed -n 's/^GATE2_E2E_RESULT tests=\([0-9][0-9]*\).*/\1/p')
  E2E_FAILURES=$(printf '%s\n' "$E2E_RESULT" | sed -n 's/.* failures=\([0-9][0-9]*\)$/\1/p')

  if [ "$E2E_TESTS" -eq 0 ]; then
    fail "Gate 2  E2E acceptance suite reported 0 tests (the file ran but asserted nothing)"
  elif [ "$E2E_FAILURES" -gt 0 ]; then
    fail "Gate 2  E2E acceptance suite (${E2E_FAILURES} of ${E2E_TESTS} failing)"
  else
    pass "Gate 2  E2E acceptance suite (${E2E_TESTS} tests; spawns src/index.ts over STDIO, real MCP JSON-RPC, stub Mindbody API)"
  fi
fi

GATE13_MIN_CHECKS=17
echo
echo "=== Gate 13: mandatory pagination (derived from Gate 1's bun test run) ==="
PAGINATION_RESULT=$(grep -E '^GATE13_PAGINATION_CHECKS passed=[0-9]+ total=[0-9]+$' "$TEST_LOG" | tail -1)

if [ -z "$PAGINATION_RESULT" ]; then
  fail "Gate 13 mandatory pagination did not run (no GATE13_PAGINATION_CHECKS from tests/pagination-gate.test.ts)"
else
  PAGINATION_PASSED=$(printf '%s\n' "$PAGINATION_RESULT" | sed -n 's/^GATE13_PAGINATION_CHECKS passed=\([0-9][0-9]*\).*/\1/p')
  PAGINATION_TOTAL=$(printf '%s\n' "$PAGINATION_RESULT" | sed -n 's/.* total=\([0-9][0-9]*\)$/\1/p')

  if [ "$PAGINATION_TOTAL" -lt "$GATE13_MIN_CHECKS" ]; then
    fail "Gate 13 mandatory pagination ran ${PAGINATION_TOTAL} checks, below its floor of ${GATE13_MIN_CHECKS}"
  elif [ "$PAGINATION_PASSED" -ne "$PAGINATION_TOTAL" ]; then
    fail "Gate 13 mandatory pagination (${PAGINATION_PASSED} of ${PAGINATION_TOTAL} checks passed; see tests/pagination-gate.test.ts output above)"
  else
    pass "Gate 13 mandatory pagination (${PAGINATION_TOTAL} checks; paged endpoints are typed to go through fetchAllPages)"
  fi
fi

echo
echo "=== Gate 3: bun run lint ==="
if bun run lint; then
  pass "Gate 3  bun run lint"
else
  fail "Gate 3  bun run lint"
fi

echo
echo "=== Gate 6: bun run typecheck ==="
if bun run typecheck; then
  pass "Gate 6  bun run typecheck"
else
  fail "Gate 6  bun run typecheck"
fi

echo
echo "=== Gate 7: bun run build (writes dist/, which is gitignored) ==="
if bun run build; then
  pass "Gate 7  bun run build"
else
  fail "Gate 7  bun run build"
fi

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