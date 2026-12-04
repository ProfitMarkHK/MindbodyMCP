#!/usr/bin/env bash
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
exec bun run "$here/mb-auth-check.ts" "$@"
