#!/usr/bin/env bash
# Starts the backend and the web dev server, and stops the container if either one exits.
#   fake  scripted fake model, temporary database, no credentials.
#   real  the configured gateway; needs the gateway settings in the environment (see
#         .env.example) and keeps the database on the /data volume.
# Chosen from ANTON_MODE if set, else real when MODEL_PROVIDER is set, else fake.
set -euo pipefail

# Explicit ANTON_MODE wins; otherwise a configured provider means the real backend.
if [ -n "${ANTON_MODE:-}" ]; then
  mode="$ANTON_MODE"
elif [ -n "${MODEL_PROVIDER:-}" ]; then
  mode=real
else
  mode=fake
fi
echo "anton entrypoint: mode=$mode" >&2

case "$mode" in
  fake) backend=(pnpm dev:fake) ;;
  real)
    export ANTON_DATABASE_PATH="${ANTON_DATABASE_PATH:-/data/anton.sqlite}"
    backend=(pnpm dev:server)
    ;;
  *)
    echo "ANTON_MODE must be 'fake' or 'real' (got '$mode')" >&2
    exit 2
    ;;
esac

"${backend[@]}" &
backend_pid=$!

# --host is the only place the web server leaves loopback inside the container; the compose
# file publishes the port on the host's loopback only.
pnpm --filter @anton/web exec vite --host 0.0.0.0 &
web_pid=$!

trap 'kill "$backend_pid" "$web_pid" 2>/dev/null || true' EXIT TERM INT

wait -n "$backend_pid" "$web_pid"
echo "a service exited, stopping the container" >&2
exit 1
