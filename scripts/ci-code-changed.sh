#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$SCRIPT_DIR/docs-only-change.sh"

is_new_branch_sha() {
  [ -z "${1//0/}" ]
}

if [ "${EVENT:-}" = pull_request ]; then
  base="${PR_BASE:-}"
  range="$base...HEAD"
elif [ "${HAS_OPEN_PR:-}" = true ]; then
  echo code=false
  exit 0
else
  base="${PUSH_BEFORE:-}"
  range="$base..HEAD"
fi

if [ -z "$base" ] || is_new_branch_sha "$base" || ! files=$(git diff --no-renames --name-only "$range" 2>/dev/null); then
  echo code=true
  exit 0
fi

if [ -n "$files" ] && printf '%s\n' "$files" | is_docs_only_change; then
  echo code=false
  echo docs=true
else
  echo code=true
fi
