#!/usr/bin/env bash
#
# Read-only beta smoke test for the Mindbody sandbox.
#
# The smoke is scripts/beta-smoke.ts, run with bun. Its network calls live in
# that TypeScript file so the gate can scan them (docs/quality-gates.md, rule 6);
# this wrapper only passes its arguments through. It never reads or writes a
# credential file: launch it in front of `op run --env-file <refs>`, where the
# refs file holds op:// references to the sandbox 1Password item.
#
# Usage:
#   op run --env-file .env.op-refs -- ./scripts/beta-smoke.sh --client-id 12345
#
# Needs bun and op on PATH. On Windows use Git Bash, not WSL: WSL does not
# inherit the environment that `op run` builds. Exit codes: 0 pass, 1 the
# credential probe or a tool/token step failed, 2 a usage refusal.

set -eu

here="$(cd "$(dirname "$0")" && pwd)"
exec bun run "$here/beta-smoke.ts" "$@"
