#!/usr/bin/env bash
# P2-05 manual check: the whole chat flow with curl only. Needs a running server, for example
# the dev-only scripted fake model (`pnpm dev:fake`), which answers slowly so a cancel can land.
#
#   BASE_URL=http://127.0.0.1:3000 infrastructure/scripts/p2-05-curl-flow.sh
#
# No secrets are involved. curl sends no Origin header, so the Host/Origin guard lets it in.
# jq is optional and only used to shorten the output.
# A POST without a body (cancel) sends no -d: `curl -d ''` adds a form content type, which is 415.
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
API="$BASE_URL/api/v1"
STREAM_MAX_SECONDS=30
CANCEL_AFTER_SECONDS=1
SETTLE_ATTEMPTS=50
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

expect_error_code() {
  [[ "$(json_string code)" == "$1" ]] || fail "expected error code $1"
}

# Streams a run's events until the server ends the stream after the terminal event.
stream_events() {
  curl -sS -N --max-time "$STREAM_MAX_SECONDS" "$API/runs/$1/events"
}

# One line, with repeated events counted: "run.started x1  assistant.delta x8  run.completed x1".
event_names() {
  { grep '^event:' || true; } | sed 's/^event: //' | uniq -c | awk '{printf "%s x%s  ", $2, $1} END {print ""}'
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

step "health"
call GET /api/v1/health 200

step "create, list, get, rename"
call POST /api/v1/conversations 201 -H "$JSON" -d '{"title":"Curl flow"}'
CONVERSATION_ID="$(json_string id)"
call GET /api/v1/conversations 200
call GET "/api/v1/conversations/$CONVERSATION_ID" 200
call PATCH "/api/v1/conversations/$CONVERSATION_ID" 200 -H "$JSON" -d '{"title":"Renamed"}'

step "validation errors"
call GET /api/v1/conversations/not-an-id 400
expect_error_code validation_failed
call POST "/api/v1/conversations/$CONVERSATION_ID/messages" 400 -H "$JSON" -d '{"text":"   "}'
expect_error_code invalid_text
call POST "/api/v1/conversations/$CONVERSATION_ID/messages" 400 -H "$JSON" \
  -d '{"text":"hi","unexpected":true}'
expect_error_code validation_failed
call POST "/api/v1/conversations/$CONVERSATION_ID/messages" 415 \
  -H 'Content-Type: application/xml' -d '<text>hi</text>'
expect_error_code unsupported_media_type

step "not found"
call GET /api/v1/conversations/conv_doesnotexist 404
expect_error_code conversation_not_found
call POST /api/v1/conversations/conv_doesnotexist/messages 404 -H "$JSON" -d '{"text":"hi"}'
expect_error_code conversation_not_found
call POST /api/v1/runs/run_doesnotexist/cancel 200

step "send a message and stream the run"
call POST "/api/v1/conversations/$CONVERSATION_ID/messages" 202 -H "$JSON" -d '{"text":"Hello"}'
RUN_ID="$(json_string runId)"
printf 'SSE events: '
stream_events "$RUN_ID" | event_names
wait_until_idle "$CONVERSATION_ID"

step "messages persisted: user and assistant"
call GET "/api/v1/conversations/$CONVERSATION_ID/messages" 200
print_messages

step "send while a run is active: 409, then cancel mid-stream"
call POST "/api/v1/conversations/$CONVERSATION_ID/messages" 202 -H "$JSON" -d '{"text":"Again"}'
RUN_ID="$(json_string runId)"
STREAM_FILE="$(mktemp)"
curl -sS -N --max-time "$STREAM_MAX_SECONDS" "$API/runs/$RUN_ID/events" >"$STREAM_FILE" &
STREAM_PID=$!
call POST "/api/v1/conversations/$CONVERSATION_ID/messages" 409 -H "$JSON" -d '{"text":"Too soon"}'
expect_error_code conversation_busy
sleep "$CANCEL_AFTER_SECONDS"
call POST "/api/v1/runs/$RUN_ID/cancel" 200
wait "$STREAM_PID"
printf 'SSE events: '
event_names <"$STREAM_FILE"
grep -q '^event: run.cancelled' "$STREAM_FILE" || fail "no run.cancelled event"
rm -f "$STREAM_FILE"
wait_until_idle "$CONVERSATION_ID"
call POST "/api/v1/runs/$RUN_ID/cancel" 200
call GET "/api/v1/conversations/$CONVERSATION_ID/messages" 200
print_messages

step "archive and unarchive"
call PATCH "/api/v1/conversations/$CONVERSATION_ID" 200 -H "$JSON" -d '{"archived":true}'
call POST "/api/v1/conversations/$CONVERSATION_ID/messages" 409 -H "$JSON" -d '{"text":"hi"}'
expect_error_code conversation_archived
call PATCH "/api/v1/conversations/$CONVERSATION_ID" 200 -H "$JSON" -d '{"archived":false}'

step "access guard: a foreign Host header is refused"
call GET /api/v1/health 403 -H 'Host: evil.example'
expect_error_code forbidden

printf '\nAll checks passed.\n'
