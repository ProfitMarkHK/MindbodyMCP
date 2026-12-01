#!/usr/bin/env bash
#
# Prepare a new git worktree of this repo: copy the local, gitignored files it lacks
# from the main checkout, then install dependencies. Run it from inside the new worktree:
#
#   bash scripts/worktree-setup.sh               # copy, then bun install --frozen-lockfile
#   bash scripts/worktree-setup.sh --no-install  # copy only
#
# Copies come from the main checkout (the first entry of `git worktree list`). A file the
# worktree already has is kept, never overwritten. Only files git ignores are copied: a
# file that is not ignored is refused, so this cannot put a credential where it could be
# committed.
#
# Copied files:
#   .env.op-refs, .env.op-refs.prod   op:// pointers for manual `op run --env-file` use.
#                                     The launchers and mcp-sidecar.sh read
#                                     ~/.config/mindbody/ instead (docs/SECRETS.md).
#   .claude/settings.local.json       this machine's Claude Code settings
set -euo pipefail

INSTALL="true"
case "${1:-}" in
  "") ;;
  --no-install) INSTALL="false" ;;
  -h|--help)
    cat <<'EOF'
Usage: bash scripts/worktree-setup.sh [--no-install]
  Copies the local ignored files from the main checkout into this worktree, then runs
  bun install --frozen-lockfile. --no-install copies only.
EOF
    exit 0 ;;
  *) echo "Unknown argument: $1" >&2; exit 2 ;;
esac

WORKTREE="$(git rev-parse --show-toplevel)"
# `git worktree list` names the main checkout first, whichever worktree this runs in.
LISTING="$(git -C "$WORKTREE" worktree list --porcelain)"
MAIN="${LISTING%%$'\n'*}"
MAIN="${MAIN#worktree }"

if [ "$MAIN" = "$WORKTREE" ]; then
  echo "This is the main checkout: nothing to copy."
else
  for rel in .env.op-refs .env.op-refs.prod .claude/settings.local.json; do
    src="$MAIN/$rel"
    dst="$WORKTREE/$rel"
    if [ -e "$dst" ]; then
      echo "kept     $rel (already in this worktree)"
      continue
    fi
    if [ ! -f "$src" ]; then
      echo "skipped  $rel (not in $MAIN)"
      continue
    fi
    if ! git -C "$WORKTREE" check-ignore -q -- "$rel"; then
      echo "refused  $rel: git does not ignore it, so it is not copied" >&2
      exit 1
    fi
    mkdir -p "$(dirname "$dst")"
    cp -p "$src" "$dst"
    echo "copied   $rel"
  done
fi

if [ "$INSTALL" = "true" ]; then
  # Bun runs lifecycle scripts through an unquoted `cd`, so a backslash in the path makes
  # `bun install` fail with ENOENT, and `bun test --cwd` fails too. Refuse here, with the reason.
  case "$WORKTREE" in
    *\\*)
      echo "Not installing: the path contains a backslash, which bun cannot handle: $WORKTREE" >&2
      echo "Move the worktree (git worktree move) to a path without one, then re-run." >&2
      exit 1 ;;
  esac
  echo "Installing dependencies (bun install --frozen-lockfile)."
  (cd "$WORKTREE" && bun install --frozen-lockfile)
else
  echo "Skipped bun install (--no-install)."
fi
