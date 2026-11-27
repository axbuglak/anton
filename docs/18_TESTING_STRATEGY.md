# 18. Testing Strategy

## 18.1 Test layers

### Unit tests
Test pure logic:
- State transitions.
- Tool selection.
- Permission evaluation.
- Approval hashing.
- Context assembly.
- Retry/backoff decisions.
- Provider response normalization.

### Integration tests
Test:
- SQLite repositories and migrations.
- FTS indexing and retrieval.
- Obsidian filesystem adapter.
- HTTP endpoints.
- SSE event sequences.
- Job recovery.
- Tool registry behavior.

### Contract tests
Run the same provider conformance suite against every provider adapter using mocks and optional live credentials.

Run tool contract tests for:
- Input validation.
- Permission metadata.
- Timeout.
- Error normalization.
- Output serialization.

### End-to-end tests
Test the main web workflow:
1. Open app.
2. Create conversation.
3. Send message.
4. Receive streamed response.
5. Reopen conversation.
6. Execute safe tool.
7. Request a high-risk tool and see approval.
8. Reject or approve.
9. Verify audit record.

## 18.2 Security tests

- Path traversal attempt against Obsidian.
- Tool call with invalid schema.
- Tool call to disabled tool.
- Tool call without permission.
- Approval with changed arguments.
- Expired approval.
- Prompt injection in retrieved note.
- Malicious MCP tool description/output.
- Secret redaction in logs.
- Unauthorized client request.
- Duplicate job delivery.

## 18.3 Reliability tests

- Restart backend during a run.
- Restart with a queued job.
- Simulate provider timeout.
- Simulate MCP server unavailable.
- Simulate database busy/locked condition.
- Simulate malformed provider stream.
- Simulate tool timeout.
- Verify no duplicate side effect after retry.

## 18.4 Performance tests

Measure rather than guess:
- Startup time.
- Idle RAM.
- Peak RAM.
- SQLite query latency.
- FTS query latency.
- Indexing throughput.
- First-token latency.
- Streaming stability.
- CPU and memory during local embeddings/OCR/STT.

Run comparable workloads on any candidate Linux hardware.


---

