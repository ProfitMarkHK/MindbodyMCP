#!/usr/bin/env bash
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

rc=0
bun scripts/review-gates.ts || rc=1
bun test --config=scripts/docs-gates.bunfig.toml \
  ./tests/deployment-docs.test.ts \
  ./tests/deviation-records.test.ts \
  ./tests/documented-parameters.test.ts \
  ./tests/oauth-sign-in.test.ts || rc=1

if [ "$rc" -ne 0 ]; then
  echo "RESULT: FAIL — a gate that reads the documentation failed."
  exit 1
fi
echo "RESULT: PASS — the gates that read the documentation are green."
