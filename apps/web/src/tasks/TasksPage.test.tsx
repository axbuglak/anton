import type { ApiClient } from "@anton/api-client";
import type { JobDto, ScheduleDto } from "@anton/shared";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { apiError, deferred, HOSTILE_TEXT } from "../memory/memory-fixtures.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { renderWithRouter } from "../testing/render-with-router.js";
import { TasksPage } from "./TasksPage.js";

afterEach(cleanup);

const T = "2026-12-11T10:00:00.000Z";

function job(overrides: Partial<JobDto> = {}): JobDto {
  return {
    id: "job_A1",
    type: "schedule.reminder",
    status: "queued",
    attempts: 0,
    maxAttempts: 3,
    scheduledAt: T,
    createdAt: T,
    updatedAt: T,
    finishedAt: null,
    errorCode: null,
    replaySafe: true,
    cancelRequested: false,
    retryable: false,
    ...overrides,
  };
}

function schedule(overrides: Partial<ScheduleDto> = {}): ScheduleDto {
  return {
    id: "sch_S1",
    kind: "interval",
    summary: "Every 30 minutes",
    timezone: "UTC",
    enabled: true,
    pauseReason: null,
    nextRunAt: T,
    lastRunAt: null,
    catchUp: "skip",
    deadLetterCount: 0,
    messagePreview: "drink water",
    createdAt: T,
    ...overrides,
  };
}

function show(jobs: JobDto[], schedules: ScheduleDto[] = [], overrides: Partial<ApiClient> = {}) {
  const listJobs = vi.fn<ApiClient["listJobs"]>(() =>
    Promise.resolve({ items: jobs, hasMore: false, nextBefore: null }),
  );
  const listSchedules = vi.fn<ApiClient["listSchedules"]>(() =>
    Promise.resolve({ items: schedules }),
  );
  const client = createFakeApiClient(undefined, { listJobs, listSchedules, ...overrides });
  const view = renderWithRouter(
    <ApiProvider client={client}>
      <TasksPage />
    </ApiProvider>,
  );
  return { listJobs, listSchedules, ...view };
}

describe("TasksPage", () => {
  it("groups jobs into upcoming, running, failed and recent and lists schedules", async () => {
    show(
      [
        job({ id: "job_Q", status: "queued" }),
        job({ id: "job_R", status: "running", attempts: 1 }),
        job({ id: "job_F", status: "failed", errorCode: "handler_failed", retryable: true }),
        job({ id: "job_D", status: "succeeded", finishedAt: T }),
      ],
      [schedule()],
    );
    const upcoming = await screen.findByRole("region", { name: "Upcoming" });
    expect(within(upcoming).getAllByRole("listitem")).toHaveLength(1);
    expect(
      within(screen.getByRole("region", { name: "Running" })).getAllByRole("listitem"),
    ).toHaveLength(1);
    const failed = screen.getByRole("region", { name: "Failed" });
    expect(within(failed).getByText("The task ran and reported a failure.")).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Recent" })).getAllByRole("listitem"),
    ).toHaveLength(1);
    expect(screen.getByText("Every 30 minutes")).toBeTruthy();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("shows a fixed text for an unknown error code, never the raw value", async () => {
    show([job({ status: "failed", errorCode: "weird_code_from_the_future" })]);
    await screen.findByRole("region", { name: "Failed" });
    expect(screen.queryByText(/weird_code/)).toBeNull();
    expect(screen.getByText("The task failed. The reason is in the server log.")).toBeTruthy();
  });

  it("offers Retry only when the server says it is retryable, and Cancel on live jobs", async () => {
    show([
      job({ id: "job_F1", status: "failed", errorCode: "approval_rejected", retryable: false }),
      job({ id: "job_F2", status: "failed", errorCode: "handler_failed", retryable: true }),
      job({ id: "job_Q", status: "queued" }),
      job({ id: "job_W", status: "awaiting_approval" }),
    ]);
    await screen.findByRole("region", { name: "Failed" });
    expect(screen.getAllByRole("button", { name: /^Retry:/ })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /^Cancel:/ })).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Open approvals" })).toBeTruthy();
  });

  it("retries a failed job, refreshes, and announces it politely", async () => {
    let failed = true;
    const retryJob = vi.fn<ApiClient["retryJob"]>(() => {
      failed = false;
      return Promise.resolve({ outcome: "retried", job: job() });
    });
    const listJobs = vi.fn<ApiClient["listJobs"]>(() =>
      Promise.resolve({
        items: [
          failed
            ? job({ status: "failed", errorCode: "handler_failed", retryable: true })
            : job({ status: "queued" }),
        ],
        hasMore: false,
        nextBefore: null,
      }),
    );
    show([], [], { retryJob, listJobs });
    fireEvent.click(await screen.findByRole("button", { name: /^Retry:/ }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe("Done. The list is up to date.");
    });
    expect(retryJob).toHaveBeenCalledWith("job_A1");
    expect(listJobs).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: /^Retry:/ })).toBeNull();
  });

  it("a refused retry shows a fixed alert text and refreshes the list", async () => {
    const retryJob = vi.fn<ApiClient["retryJob"]>(() =>
      Promise.reject(apiError("job_not_retryable", 409)),
    );
    const { listJobs } = show(
      [job({ status: "failed", errorCode: "handler_failed", retryable: true })],
      [],
      { retryJob },
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Retry:/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("may already have acted");
    await waitFor(() => {
      expect(listJobs).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps the button focusable and ignores a second click while an action is in flight", async () => {
    const pending = deferred<{ outcome: "cancelled"; job: JobDto }>();
    const cancelJob = vi.fn<ApiClient["cancelJob"]>(() => pending.promise);
    show([job({ id: "job_Q1" }), job({ id: "job_Q2" })], [], { cancelJob });
    const buttons = await screen.findAllByRole("button", { name: /^Cancel/ });
    const first = buttons[0] as HTMLElement;
    first.focus();
    fireEvent.click(first);
    fireEvent.click(buttons[1] as HTMLElement);
    fireEvent.click(first);
    expect(cancelJob).toHaveBeenCalledTimes(1);
    expect(first.getAttribute("aria-disabled")).toBe("true");
    expect((first as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(first);
    pending.resolve({ outcome: "cancelled", job: job({ status: "cancelled" }) });
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Done");
    });
  });

  it("pauses and resumes a schedule, and shows why a schedule is paused", async () => {
    const pauseSchedule = vi.fn<ApiClient["pauseSchedule"]>(() =>
      Promise.resolve({ outcome: "paused", schedule: schedule({ enabled: false }) }),
    );
    show(
      [],
      [
        schedule(),
        schedule({ id: "sch_S2", enabled: false, pauseReason: "dead_letters", deadLetterCount: 3 }),
      ],
      {
        pauseSchedule,
      },
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Pause:/ }));
    await waitFor(() => {
      expect(pauseSchedule).toHaveBeenCalledWith("sch_S1");
    });
    expect(screen.getByText(/Paused after repeated failures/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Resume:/ })).toBeTruthy();
    expect(screen.getByText(/3 failures in a row/)).toBeTruthy();
  });

  it("shows the reminder preview as inert, labelled plain text", async () => {
    const { container } = show([], [schedule({ messagePreview: HOSTILE_TEXT.slice(0, 80) })]);
    await screen.findByRole("region", { name: "Schedules" });
    expect(screen.getByText(/Reminder text \(untrusted\)/)).toBeTruthy();
    expect(container.querySelector("img, script, a[href^='javascript']")).toBeNull();
  });

  it("shows an alert and Try again when the first load fails", async () => {
    const listJobs = vi
      .fn<ApiClient["listJobs"]>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue({ items: [], hasMore: false, nextBefore: null });
    show([], [], { listJobs });
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByRole("region", { name: "Upcoming" });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
