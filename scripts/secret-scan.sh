#!/usr/bin/env bash
set -uo pipefail

TARGET="${1:-.}"

is_linked_worktree() {
  [ -f "$1/.git" ]
}

exclude_flags=()
excluded=""
worktrees=$(git -C "$TARGET" worktree list --porcelain 2>/dev/null) || worktrees=""
self_root=$(git -C "$TARGET" rev-parse --show-toplevel 2>/dev/null) || self_root=""
target_abs=$(cd "$TARGET" 2>/dev/null && pwd -P) || target_abs="$TARGET"

if [ -n "$worktrees" ]; then
  while IFS= read -r wt; do
    wt=${wt#worktree }
    wt=${wt%\"}; wt=${wt#\"}
    [ -n "$wt" ] || continue
    [ "$wt" = "$self_root" ] && continue
    case "$wt" in "$target_abs"/*) ;; *) continue ;; esac
    is_linked_worktree "$wt" || continue
    exclude_flags+=("--exclude-dir=$(basename "$wt")")
    excluded="${excluded}    ${wt}"$'\n'
    same_named_dirs_also_excluded=$(find "$target_abs" -type d -name "$(basename "$wt")" -not -path "$wt" -not -path "*/.git/*" -not -path "*/node_modules/*" 2>/dev/null | head -5)
    if [ -n "$same_named_dirs_also_excluded" ]; then
      echo "::warning::Excluded by name, so these are unscanned too (not worktrees):"
      printf '%s\n' "$same_named_dirs_also_excluded" | sed 's/^/    /'
    fi
  done <<<"$worktrees"
fi

if [ -n "$excluded" ]; then
  echo "Nested linked worktrees inside ${TARGET} are separate checkouts and are out of"
  echo "scope for this scan (each one runs this script from its own root):"
  printf '%s' "$excluded"
fi

secret_pattern="([A-Z0-9_]*(API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|ACCESS_KEY)[A-Z0-9_]*)[[:space:]]*[:=][[:space:]]*[\"'][^\"']{8,}[\"']|-----BEGIN [A-Z ]*PRIVATE KEY-----"

rc=0
hits=$(grep -rlE "$secret_pattern" \
    --exclude-dir=.git \
    --exclude-dir=node_modules \
    --exclude-dir=dist \
    --exclude-dir=coverage \
    --exclude='*.md' \
    --exclude='.env' --exclude='.env.*' \
    --exclude='*.local' --exclude='*.local.*' \
    --exclude='*.example' --exclude='*.example.*' \
    --exclude='bun.lock' --exclude='package-lock.json' \
    ${exclude_flags[@]+"${exclude_flags[@]}"} \
    "$TARGET" ) || rc=$?

case "$rc" in
  1) echo "[PASS] No hardcoded secrets found in target: $TARGET"
     exit 0 ;;
  0) echo "::error::Possible hardcoded secret. Filenames only - values are never printed."
     printf '%s\n' "$hits" | sort
     echo "Remove it and ROTATE the credential."
     echo "[FAIL] Secret scan found matches in target: $TARGET"
     exit 1 ;;
  *) echo "::error::Secret scan itself failed (grep exit $rc). Failing closed, not open."
     echo "[FAIL] Secret scan could not complete for target: $TARGET"
     exit 1 ;;
esac
