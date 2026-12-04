#!/usr/bin/env bash
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec bun --no-env-file run "$script_dir/live-e2e.ts" "$@"
