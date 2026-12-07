#!/usr/bin/env bash
# P3-04 manual check: the agent loop with a tool, using curl only. Needs the dev-only server
# (`pnpm dev:fake`), because only it registers the harmless `system.echo` tool and a scripted model
# that calls it. Production registers no tools.
#
#   BASE_URL=http://127.0.0.1:3000 infrastructure/scripts/p3-04-tool-flow.sh
#
# Use a temporary database: `pnpm dev:fake` creates one unless ANTON_DATABASE_PATH is set.
# No secrets are involved. curl sends no Origin header, so the Host/Origin guard lets it in.
# jq is optional and only used to shorten the output.
#
# Scripted model: "/echo <text>" asks for one system.echo call and then answers; "/loop" asks for
# another call in every round, so the run stops at a limit (set ANTON_AGENT_MAX_TOOL_ROUNDS low
# for a quick demo).
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
API="$BASE_URL/api/v1"
STREAM_MAX_SECONDS=60
SETTLE_ATTEMPTS=300
JSON='Content-Type: application/json'

STATUS=""
BODY=""

step() { printf '\n== %s\n' "$1"; }

fail() {
  printf 'FAILED: %s\n' "$1" >&2
  exit 1
}

# The first string value of a JSON key. Enough for these flat responses, and needs no jq.
json_string() {
  grep -o "\"$1\":\"[^\"]*\"" <<<"$BODY" | head -n 1 | cut -d '"' -f 4
}

# call METHOD PATH EXPECTED_STATUS [curl args...]: sets STATUS and BODY, and fails on a mismatch.
call() {
  local method="$1" path="$2" expected="$3"
  shift 3
  local response
  response="$(curl -sS -X "$method" -w '\n%{http_code}' "$@" "$BASE_URL$path")"
  STATUS="${response##*$'\n'}"
  BODY="${response%$'\n'*}"
  printf '%s %s -> %s %s\n' "$method" "$path" "$STATUS" "$BODY"
  [[ "$STATUS" == "$expected" ]] || fail "expected $expected for $method $path"
}

# One line, with repeated events counted: "run.started x1  tool.requested x1  run.completed x1".
event_names() {
  { grep '^event:' || true; } | sed 's/^event: //' | uniq -c | awk '{printf "%s x%s  ", $2, $1} END {print ""}'
}

# Streams a run's events into a file until the server ends the stream after the terminal event.
stream_to_file() {
  curl -sS -N --max-time "$STREAM_MAX_SECONDS" "$API/runs/$1/events" >"$2"
}

wait_until_idle() {
  local attempt
  for ((attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++)); do
    if curl -sS "$API/conversations/$1" | grep -q '"activeRunId":null'; then
      return
    fi
    sleep 0.1
  done
  fail "the conversation never became idle"
}

print_messages() {
  if command -v jq >/dev/null 2>&1; then
    jq -r '.items[] | "  \(.sequence) \(.role) \(.status): \(.text[0:70])"' <<<"$BODY"
  else
    grep -o '"role":"[^"]*","status":"[^"]*"' <<<"$BODY" | sed 's/^/  /'
  fi
}

count_matches() {
  { grep -o "$1" <<<"$2" || true; } | wc -l | tr -d ' '
}

# send_and_stream CONVERSATION_ID TEXT: sends, streams the run into STREAM_FILE, waits until idle.
send_and_stream() {
  call POST "/api/v1/conversations/$1/messages" 202 -H "$JSON" -d "{\"text\":\"$2\"}"
  local run_id
  run_id="$(json_string runId)"
  stream_to_file "$run_id" "$STREAM_FILE"
  printf 'SSE events: '
  event_names <"$STREAM_FILE"
  wait_until_idle "$1"
}

STREAM_FILE="$(mktemp)"
trap 'rm -f "$STREAM_FILE"' EXIT

step "health"
call GET /api/v1/health 200

step "create a conversation"
call POST /api/v1/conversations 201 -H "$JSON" -d '{"title":"Tool flow"}'
CONVERSATION_ID="$(json_string id)"

step "/echo hello: the model calls system.echo, then answers"
send_and_stream "$CONVERSATION_ID" "/echo hello"
for event in run.started tool.requested tool.started tool.completed run.completed; do
  grep -q "^event: $event\$" "$STREAM_FILE" || fail "no $event event"
done
grep -q '^event: run.failed' "$STREAM_FILE" && fail "the run failed"
grep -q '^event: assistant.delta' "$STREAM_FILE" || fail "no final answer text"

step "messages persisted: user, assistant (tool call), tool result, assistant (answer)"
call GET "/api/v1/conversations/$CONVERSATION_ID/messages" 200
print_messages
grep -q '"role":"tool"' <<<"$BODY" || fail "no tool-role message was stored"

step "/loop: the model calls a tool in every round until the limit stops the run"
send_and_stream "$CONVERSATION_ID" "/loop"
COMPLETED="$(count_matches '^event: tool.completed' "$(cat "$STREAM_FILE")")"
[[ "$COMPLETED" -ge 2 ]] || fail "expected several tool rounds, saw $COMPLETED"
printf 'tool.completed events in the loop run: %s\n' "$COMPLETED"
grep -q '^event: run\.' "$STREAM_FILE" || fail "no run terminal event"
call GET "/api/v1/conversations/$CONVERSATION_ID/messages?limit=100" 200
print_messages
printf 'Last message (the limit notice):\n'
if command -v jq >/dev/null 2>&1; then
  jq -r '.items | map(select(.role == "assistant")) | last | .text' <<<"$BODY" | sed 's/^/  /'
fi

printf '\nAll checks passed.\n'
