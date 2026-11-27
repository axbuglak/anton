# 13. Events, Scheduling and Background Jobs

## 13.1 Objective

Anton should eventually be proactive: it can run scheduled checks, process new files, synchronize integrations and notify the user.

## 13.2 Initial design

Use an internal event dispatcher plus a durable SQLite-backed job queue.

Do not introduce Redis, RabbitMQ or Kafka initially.

## 13.3 Job lifecycle

Suggested states:
- queued
- scheduled
- running
- awaiting_approval
- succeeded
- failed
- cancelled

A job record should include:
- ID and type.
- Payload.
- Scheduled time.
- Attempt count.
- Maximum attempts.
- Lease/lock expiry.
- Idempotency key.
- Last error.
- Created/updated timestamps.

## 13.4 Reliability

- Recover due jobs after restart.
- Use leases to prevent concurrent workers from claiming the same job.
- Retry only appropriate transient failures.
- Use exponential backoff with a maximum.
- Make side-effecting handlers idempotent where possible.
- Record every attempt.
- Dead-letter or pause repeatedly failing jobs.
- Allow user cancellation.

## 13.5 Event categories

- User events: message received, approval decided.
- Scheduled events: reminder due, periodic sync.
- External events: Home Assistant state change, provider webhook.
- Internal events: file indexed, run completed, integration error.

## 13.6 Proactive behavior

Start with explicit scheduled tasks created by the user. Later, allow the assistant to suggest schedules, but require user confirmation before activating them.

Notifications should be useful and rate-limited. Avoid spamming the user or generating repeated notifications for the same event.


---

