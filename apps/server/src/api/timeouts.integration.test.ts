import net from "node:net";
import { describe, expect, it } from "vitest";
import { stallingScript } from "../application/chat-test-harness.js";
import { waitUntil } from "../sse/sse.test-support.js";
import { useApiHarness } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const SHORT_MS = 300;
const CHECK_INTERVAL_MS = 50;
const WAIT_PAST_TIMEOUTS_MS = SHORT_MS * 4;
const CLOSE_DEADLINE_MS = SHORT_MS * 10;
const CONVERSATIONS = "/api/v1/conversations";

const startHarness = useApiHarness({
  timeouts: { requestMs: SHORT_MS, connectionMs: SHORT_MS, checkIntervalMs: CHECK_INTERVAL_MS },
});

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe("server timeouts", { timeout: TEST_TIMEOUT_MS }, () => {
  it("keeps an idle SSE stream open past the request and connection timeouts", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    harness.provider.enqueue(stallingScript("partial "));
    const sent = await harness.json("POST", `${CONVERSATIONS}/${conversationId}/messages`, {
      text: "hold",
    });
    const { runId } = sent.body as { runId: string };
    const client = harness.openEventStream(runId);
    await waitUntil(() => client.text().includes("event: assistant.delta"));

    await sleep(WAIT_PAST_TIMEOUTS_MS);
    await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
    await client.ended;

    expect(client.endedCleanly()).toBe(true);
    expect(client.text()).toContain("event: run.cancelled");
  });

  it("closes a connection whose request body stalls", async () => {
    const harness = await startHarness();
    const socket = net.connect({ host: "127.0.0.1", port: harness.port });
    const closed = new Promise<void>((resolve) => {
      socket.on("close", () => {
        resolve();
      });
      socket.on("error", () => undefined);
    });
    socket.write(
      [
        `POST ${CONVERSATIONS} HTTP/1.1`,
        `Host: 127.0.0.1:${String(harness.port)}`,
        "Content-Type: application/json",
        "Content-Length: 1000",
        "",
        '{"title":"x',
      ].join("\r\n"),
    );

    const outcome = await Promise.race([
      closed.then(() => "closed" as const),
      sleep(CLOSE_DEADLINE_MS).then(() => "open" as const),
    ]);
    socket.destroy();

    expect(outcome).toBe("closed");
  });
});
