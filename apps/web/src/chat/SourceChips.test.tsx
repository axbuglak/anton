import type { RunDto, RunSourceDto } from "@anton/shared";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { HOSTILE_TEXT } from "../memory/memory-fixtures.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import type { RunStatus } from "./chat-types.js";
import { MessageBubble } from "./MessageBubble.js";
import { SourceChips } from "./SourceChips.js";
import { useRunSources } from "./use-run-sources.js";

afterEach(cleanup);

const source = (overrides: Partial<RunSourceDto> = {}): RunSourceDto => ({
  type: "note",
  ref: "Projects/Plan.md",
  chunkId: "chk_1",
  contentHash: "a".repeat(64),
  ...overrides,
});

function runDto(overrides: Partial<RunDto> = {}): RunDto {
  return {
    id: "run_1",
    conversationId: "conv_1",
    status: "completed",
    startedAt: "2026-03-01T10:00:00.000Z",
    updatedAt: "2026-03-01T10:00:01.000Z",
    completedAt: "2026-03-01T10:00:01.000Z",
    error: null,
    finishReason: "stop",
    usage: null,
    userMessageId: "msg_u",
    assistantMessageId: "msg_a",
    sources: [source()],
    ...overrides,
  };
}

describe("SourceChips", () => {
  it("shows a Used row with a text label of the source type and the ref as text", () => {
    render(
      <SourceChips
        sources={[source(), source({ type: "memory", ref: "mem_X1", chunkId: null })]}
      />,
    );

    expect(screen.getByText("Used:")).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items[0]?.textContent).toBe("Note Projects/Plan.md");
    expect(items[1]?.textContent).toBe("Memory mem_X1");
  });

  it("renders a hostile path as inert wrapped text with no link", () => {
    render(
      <SourceChips
        sources={[source({ ref: HOSTILE_TEXT }), source({ ref: "z".repeat(100_000) })]}
      />,
    );

    expect(document.querySelector("a, img, script")).toBeNull();
    expect(document.body.textContent).toContain("<img src=x");
    expect(document.body.textContent).not.toMatch(/[\u202E\u200B]/);
    expect(document.querySelectorAll(".source-chip__ref.wrap")).toHaveLength(2);
    expect(
      (document.querySelectorAll(".source-chip__ref")[1]?.textContent ?? "").length,
    ).toBeLessThan(1100);
  });

  it("appears under an assistant bubble only when sources are given", () => {
    const message = {
      key: "msg_a",
      id: "msg_a",
      role: "assistant" as const,
      status: "complete" as const,
      text: "Answer",
    };
    const { rerender } = render(<MessageBubble message={message} />);
    expect(screen.queryByText("Used:")).toBeNull();

    rerender(<MessageBubble message={message} sources={[]} />);
    expect(screen.queryByText("Used:")).toBeNull();

    rerender(<MessageBubble message={message} sources={[source()]} />);
    expect(screen.getByText("Used:")).toBeTruthy();
  });
});

function wrapperFor(getRun: (id: string, options?: { signal?: AbortSignal }) => Promise<RunDto>) {
  const client = createFakeApiClient(undefined, { getRun });
  return ({ children }: { children: ReactNode }) => (
    <ApiProvider client={client}>{children}</ApiProvider>
  );
}

describe("useRunSources", () => {
  it("does nothing while the run is still going or there is no run", () => {
    const getRun = vi.fn(() => Promise.resolve(runDto()));
    const wrapper = wrapperFor(getRun);

    renderHook(() => useRunSources(null, "idle"), { wrapper });
    renderHook(() => useRunSources("run_1", "streaming"), { wrapper });
    expect(getRun).not.toHaveBeenCalled();
  });

  it("reads the run after it ended and links the sources to the assistant message id", async () => {
    const { result } = renderHook(() => useRunSources("run_1", "completed"), {
      wrapper: wrapperFor(() => Promise.resolve(runDto())),
    });

    await waitFor(() => {
      expect(result.current).toEqual({ runId: "run_1", messageId: "msg_a", items: [source()] });
    });
  });

  it("shows nothing for a run without sources or without an assistant message", async () => {
    const getRun = vi.fn(() => Promise.resolve(runDto({ sources: [] })));
    const { result } = renderHook(() => useRunSources("run_1", "completed"), {
      wrapper: wrapperFor(getRun),
    });

    await waitFor(() => {
      expect(getRun).toHaveBeenCalled();
    });
    expect(result.current).toBeNull();
  });

  it("omits the chips silently when the request fails", async () => {
    const getRun = vi.fn(() => Promise.reject(new Error("boom")));
    const { result } = renderHook(() => useRunSources("run_1", "failed"), {
      wrapper: wrapperFor(getRun),
    });

    await waitFor(() => {
      expect(getRun).toHaveBeenCalled();
    });
    expect(result.current).toBeNull();
  });

  it("hides the sources of the previous run as soon as a new run starts", async () => {
    const { result, rerender } = renderHook(
      ({ runId, status }: { runId: string; status: RunStatus }) => useRunSources(runId, status),
      {
        wrapper: wrapperFor(() => Promise.resolve(runDto())),
        initialProps: { runId: "run_1", status: "completed" as RunStatus },
      },
    );
    await waitFor(() => {
      expect(result.current).not.toBeNull();
    });

    rerender({ runId: "run_2", status: "streaming" });
    expect(result.current).toBeNull();
  });

  it("aborts the request when it unmounts", () => {
    let signal: AbortSignal | undefined;
    const { unmount } = renderHook(() => useRunSources("run_1", "completed"), {
      wrapper: wrapperFor((_id, options) => {
        signal = options?.signal;
        return new Promise<RunDto>(() => undefined);
      }),
    });

    unmount();
    expect(signal?.aborted).toBe(true);
  });
});
