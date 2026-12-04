#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

PROFILE="sandbox"
PORT=""
BACKGROUND="false"
STOP="false"
READINESS_TIMEOUT_SECONDS=90

usage() {
  cat <<'EOF'
Start a loopback Streamable HTTP MCP sidecar, resolving credentials from 1Password.
Manual use only: nothing runs at login. macOS and Linux.

Runs: op run --env-file <refs> -- bun --watch run <entry> \
        --transport http --port <port> --host 127.0.0.1
  <entry>  scripts/dev-sandbox.ts for sandbox (site pinned to -99), src/index.ts for prod
  <refs>   ~/.config/mindbody/<profile>.env, op:// pointers only (MINDBODY_OP_REF_FILE
           overrides it)

--background assumes the 1Password app integration, so the unlock prompt is a GUI
dialog. If your CLI falls back to a console password prompt, run in the foreground.

Options:
  -p, --profile sandbox|prod   Credential profile (default: sandbox)
      --port <n>               Loopback port (default: 3000 sandbox, 3001 prod)
  -d, --background             Detach, then poll /health until it answers
      --stop                   Stop a running sidecar (kills the process tree)
  -h, --help                   Show this help

Examples:
  ./scripts/mcp-sidecar.sh
  ./scripts/mcp-sidecar.sh --profile prod --background
  ./scripts/mcp-sidecar.sh --profile prod --stop
EOF
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --profile|-p)
      if [ $# -lt 2 ]; then echo "--profile needs a value (sandbox|prod)" >&2; exit 2; fi
      PROFILE="$2"; shift 2 ;;
    --port)
      if [ $# -lt 2 ]; then echo "--port needs a value" >&2; exit 2; fi
      PORT="$2"; shift 2 ;;
    --background|-d) BACKGROUND="true"; shift ;;
    --stop)       STOP="true"; shift ;;
    --help|-h)    usage 0 ;;
    *) echo "Unknown argument: $1" >&2; usage 2 ;;
  esac
done

require_digits_only_port() {
  case "$1" in
    *[!0-9]*) echo "Invalid --port '$1' (expected a number)" >&2; exit 2 ;;
  esac
}

default_port_for_profile() {
  case "$1" in prod) echo "3001" ;; *) echo "3000" ;; esac
}

case "$PROFILE" in
  sandbox) ENTRY="$ROOT/scripts/dev-sandbox.ts" ;;
  prod)    ENTRY="$ROOT/src/index.ts" ;;
  *) echo "Invalid --profile '$PROFILE' (expected sandbox or prod)" >&2; exit 2 ;;
esac
REFS="${MINDBODY_OP_REF_FILE:-$HOME/.config/mindbody/$PROFILE.env}"
PORT="${PORT:-$(default_port_for_profile "$PROFILE")}"
require_digits_only_port "$PORT"
STOP_CMD="$0 --profile $PROFILE --port $PORT --stop"

STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/mindbody-mcp"
mkdir -p "$STATE_DIR"
PID_FILE="$STATE_DIR/sidecar-$PROFILE.pid"
LOG_OUT="$STATE_DIR/sidecar-$PROFILE.log"
LOG_ERR="$STATE_DIR/sidecar-$PROFILE.err.log"

HEALTH_URL="http://127.0.0.1:$PORT/health"
MCP_URL="http://127.0.0.1:$PORT/mcp"

healthy() { curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; }

port_owner_pid() {
  if command -v lsof >/dev/null 2>&1; then
    # lsof exits 1 when nothing listens on the port. No listener means no stale owner.
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true
  fi
}

kill_tree() {
  local pid="$1" child
  # pgrep exits 1 when the process has no children. That is the normal leaf case.
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child"
  done
  # The process may already have exited, which is what a stop wants.
  kill "$pid" 2>/dev/null || true
}

is_this_profiles_sidecar_by_command_line() {
  local args
  # ps fails when the pid has already gone. An empty command line then fails the match below.
  args="$(ps -o args= -p "$1" 2>/dev/null || true)"
  case "$args" in
    *"$ENTRY"*"--transport http"*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$STOP" = "true" ]; then
  targets=""
  if [ -f "$PID_FILE" ]; then
    pid_from_file="$(tr -dc '0-9' <"$PID_FILE")"
    if [ -n "$pid_from_file" ] && is_this_profiles_sidecar_by_command_line "$pid_from_file"; then
      targets="$pid_from_file"
    fi
  fi
  rm -f "$PID_FILE"

  for owner in $(port_owner_pid); do
    if ! is_this_profiles_sidecar_by_command_line "$owner"; then
      echo "Port $PORT is held by pid $owner, which is not a sidecar for profile $PROFILE. Not stopping it." >&2
      exit 1
    fi
    case " $targets " in
      *" $owner "*) ;;
      *) targets="$targets $owner" ;;
    esac
  done

  if [ -z "$(echo "$targets" | tr -d ' ')" ]; then
    echo "No sidecar for profile $PROFILE is running on 127.0.0.1:$PORT."
    exit 0
  fi

  for pid in $targets; do
    kill_tree "$pid"
  done
  echo "Stopped sidecar (pid $(echo $targets | tr ' ' ',')) on port $PORT."
  exit 0
fi

if healthy; then
  owners="$(port_owner_pid)"
  ours="false"
  for owner in $owners; do
    if is_this_profiles_sidecar_by_command_line "$owner"; then ours="true"; else ours="false"; break; fi
  done
  if [ "$ours" != "true" ]; then
    echo "Something answers on 127.0.0.1:$PORT but it cannot be confirmed as a sidecar for profile $PROFILE (pid $(echo ${owners:-unknown}))." >&2
    echo "Not using it. Free the port, or pass --port. Confirming a sidecar needs lsof and ps -o." >&2
    exit 1
  fi
  cat <<EOF
Already running and healthy.
  MCP:    $MCP_URL
  health: $HEALTH_URL
  stop:   $STOP_CMD
EOF
  exit 0
fi

# port_owner_pid returns non-zero when nothing holds the port. That means no stale owner.
stale="$(port_owner_pid || true)"
if [ -n "${stale:-}" ]; then
  echo "Port $PORT is held by pid $(echo $stale) but /health does not answer." >&2
  echo "Stop it first: $STOP_CMD" >&2
  exit 1
fi

if [ ! -f "$REFS" ]; then
  cat >&2 <<EOF
Missing refs file: $REFS

It must contain only op:// pointers, one per line, e.g.
  MINDBODY_API_KEY=op://<vault>/<item>/MINDBODY_API_KEY

Create it from config/op-refs/$PROFILE.env.example, or point MINDBODY_OP_REF_FILE at
your file. See docs/SECRETS.md, Ref files.
EOF
  exit 1
fi

for tool in op bun; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "'$tool' is not on PATH." >&2
    exit 1
  fi
done

if [ "$PROFILE" = "prod" ]; then
  printf '\033[33mPROFILE: prod - this connects to the LIVE Mindbody site.\033[0m\n'
fi

export MCP_ALLOW_UNAUTHENTICATED=true

OP_ARGS=(
  run --env-file "$REFS" --
  bun --watch run "$ENTRY" --transport http --port "$PORT" --host 127.0.0.1
)

if [ "$BACKGROUND" != "true" ]; then
  echo "Starting sidecar (foreground). Unlock 1Password when prompted."
  echo "  MCP:    $MCP_URL"
  echo "  health: $HEALTH_URL"
  echo "  stop:   Ctrl-C, or $STOP_CMD"
  echo
  exec op "${OP_ARGS[@]}"
fi

echo "Starting sidecar in the background. Unlock 1Password when prompted."

nohup op "${OP_ARGS[@]}" >>"$LOG_OUT" 2>>"$LOG_ERR" &
PID=$!
echo "$PID" >"$PID_FILE"
# disown is best effort: if it fails the job stays attached to this shell, and the PID file still records it.
disown "$PID" 2>/dev/null || true

elapsed=0
while [ "$elapsed" -lt "$READINESS_TIMEOUT_SECONDS" ]; do
  if healthy; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 1
  elapsed=$((elapsed + 1))
done

if ! healthy; then
  echo >&2
  echo "Sidecar did not become healthy within ${READINESS_TIMEOUT_SECONDS}s. The HTTP health probe may be missing from PATH; check the log." >&2
  if [ -f "$LOG_ERR" ]; then
    echo '--- last stderr lines ---' >&2
    tail -n 15 "$LOG_ERR" >&2
  fi
  kill_tree "$PID"
  rm -f "$PID_FILE"
  echo "Cleaned up pid $PID." >&2
  exit 1
fi

cat <<EOF

Sidecar is up.
  MCP:    $MCP_URL
  health: $HEALTH_URL
  pid:    $PID  (recorded in $PID_FILE)
  logs:   $LOG_OUT
          $LOG_ERR
  stop:   $STOP_CMD

Client config (stdio-only clients):
  { "mcpServers": { "mindbody": { "command": "npx",
      "args": ["-y", "mcp-remote", "$MCP_URL"] } } }
EOF
