#!/usr/bin/env bash
#
# live-e2e.sh — compatibility entry point for scripts/live-e2e.ts.
#
# The wrapper used to prompt for sandbox credentials and offer --save, which
# wrote them in plain text to ~/.config/mindbody-live-e2e.env. That file is gone
# (issue #95). The TypeScript entry point reads the sandbox 1Password service
# account token and the sandbox op:// references file, resolves the values with
# one short-lived `op inject`, and passes them to the live tier as
# MINDBODY_TEST_* environment variables. No credential is written to disk or
# passed in argv; only the sandbox profile can be used. --no-env-file keeps a
# plaintext .env from supplying values in either this process or the test child.
#
# Usage: scripts/live-e2e.sh [-h | --help]

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec bun --no-env-file run "$script_dir/live-e2e.ts" "$@"
