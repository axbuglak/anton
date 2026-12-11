import type { JobDto, ScheduleDto } from "@anton/shared";
import { useEffect, useRef, type ReactElement } from "react";
import { Link } from "../routing/Link.js";
import {
  errorText,
  formatTime,
  jobTypeText,
  LOAD_FAILED,
  MORE_NOTE,
  PAUSE_TEXT,
  previewText,
  scheduleSummaryText,
  STATUS_TEXT,
} from "./task-text.js";
import { useTasks, type TasksController } from "./use-tasks.js";

const RECENT_LIMIT = 10;

/** The button stays focusable while busy (aria-disabled, not disabled), and a click is ignored. */
function ActionButton(props: {
  readonly label: string;
  readonly name: string;
  readonly busy: boolean;
  readonly anyBusy: boolean;
  readonly onClick: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      className="button"
      aria-label={`${props.label}: ${props.name}`}
      aria-disabled={props.anyBusy}
      data-busy={props.busy ? "true" : undefined}
      onClick={() => {
        if (!props.anyBusy) props.onClick();
      }}
    >
      {props.busy ? `${props.label}…` : props.label}
    </button>
  );
}

function JobRow({
  job,
  controller,
}: {
  readonly job: JobDto;
  readonly controller: TasksController;
}): ReactElement {
  const { busy } = controller;
  const anyBusy = busy !== null;
  const name = `${jobTypeText(job.type)} ${job.id}`;
  const cancellable = ["queued", "scheduled", "running"].includes(job.status);
  return (
    <li className="task-row" data-status={job.status}>
      <div className="task-row__main">
        <strong>{jobTypeText(job.type)}</strong>{" "}
        <span className="task-row__status">{STATUS_TEXT[job.status]}</span>
        <p className="task-row__meta">
          Attempt {String(job.attempts)} of {String(job.maxAttempts)} · due{" "}
          {formatTime(job.scheduledAt)}
          {job.finishedAt === null ? "" : ` · finished ${formatTime(job.finishedAt)}`}
          {job.cancelRequested ? " · stopping" : ""}
        </p>
        {job.status === "failed" ? (
          <p className="task-row__error">{errorText(job.errorCode)}</p>
        ) : null}
        {job.status === "awaiting_approval" ? (
          <p className="task-row__meta">
            <Link to={{ kind: "approvals" }}>Open approvals</Link>
          </p>
        ) : null}
      </div>
      <div className="task-row__actions">
        {job.status === "failed" && job.retryable ? (
          <ActionButton
            label="Retry"
            name={name}
            busy={busy === `retry:${job.id}`}
            anyBusy={anyBusy}
            onClick={() => {
              controller.retry(job.id);
            }}
          />
        ) : null}
        {cancellable && !job.cancelRequested ? (
          <ActionButton
            label="Cancel"
            name={name}
            busy={busy === `cancel:${job.id}`}
            anyBusy={anyBusy}
            onClick={() => {
              controller.cancel(job.id);
            }}
          />
        ) : null}
      </div>
    </li>
  );
}

function ScheduleRow({
  schedule,
  controller,
}: {
  readonly schedule: ScheduleDto;
  readonly controller: TasksController;
}): ReactElement {
  const { busy } = controller;
  const anyBusy = busy !== null;
  const name = scheduleSummaryText(schedule.summary);
  return (
    <li className="task-row" data-status={schedule.enabled ? "active" : "paused"}>
      <div className="task-row__main">
        <strong>{name}</strong>{" "}
        <span className="task-row__status">
          {schedule.enabled ? "Active" : PAUSE_TEXT[schedule.pauseReason ?? "user"]}
        </span>
        {/* Untrusted: written by you or an earlier model request. Plain text only. */}
        <p className="task-row__meta">
          Reminder text (untrusted): {previewText(schedule.messagePreview)}
        </p>
        <p className="task-row__meta">
          Next {formatTime(schedule.nextRunAt)} · last {formatTime(schedule.lastRunAt)} ·{" "}
          {schedule.timezone}
          {schedule.deadLetterCount > 0
            ? ` · ${String(schedule.deadLetterCount)} failures in a row`
            : ""}
        </p>
      </div>
      <div className="task-row__actions">
        {schedule.enabled ? (
          <ActionButton
            label="Pause"
            name={name}
            busy={busy === `pause:${schedule.id}`}
            anyBusy={anyBusy}
            onClick={() => {
              controller.pause(schedule.id);
            }}
          />
        ) : (
          <ActionButton
            label="Resume"
            name={name}
            busy={busy === `resume:${schedule.id}`}
            anyBusy={anyBusy}
            onClick={() => {
              controller.resume(schedule.id);
            }}
          />
        )}
      </div>
    </li>
  );
}

function Section({
  title,
  empty,
  children,
  count,
}: {
  readonly title: string;
  readonly empty: string;
  readonly count: number;
  readonly children: ReactElement | ReactElement[];
}): ReactElement {
  return (
    <section className="tasks__section" aria-label={title}>
      <h3 className="tasks__heading">
        {title} <span className="muted">({String(count)})</span>
      </h3>
      {count === 0 ? <p className="muted">{empty}</p> : <ul className="tasks__list">{children}</ul>}
    </section>
  );
}

/**
 * Background work (P7-09, ADR-0059): upcoming, running, failed and recent jobs, and the
 * schedules with Pause and Resume. Everything is plain text. No payload and no error message
 * ever reaches this page: failures show a fixed line for a closed code.
 */
export function TasksPage(): ReactElement {
  const controller = useTasks();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);
  const { state, note, success, busy } = controller;
  // A row moves to another section after an action, so the button that had focus can be gone.
  // Then focus goes to the heading, never to the page.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && busy === null) {
      const active = document.activeElement;
      if (active === null || active === document.body) headingRef.current?.focus();
    }
    wasBusy.current = busy !== null;
  }, [busy]);

  return (
    <section className="tasks" aria-labelledby="tasks-title">
      <h2 id="tasks-title" ref={headingRef} tabIndex={-1} className="memory__title">
        Tasks
      </h2>
      <p className="muted">
        Background work and reminders. New reminders are created in a conversation and need your
        approval there.
      </p>
      {note === null ? null : <p role="alert">{note}</p>}
      <p role="status" className="muted">
        {success ?? ""}
      </p>
      {state.status === "failed" ? (
        <p role="alert">
          {LOAD_FAILED}{" "}
          <button
            type="button"
            className="button"
            onClick={() => {
              controller.reload();
            }}
          >
            Try again
          </button>
        </p>
      ) : state.status === "loading" ? (
        <p className="muted">Loading…</p>
      ) : (
        <TasksLists state={state} controller={controller} />
      )}
    </section>
  );
}

function TasksLists({
  state,
  controller,
}: {
  readonly state: Extract<ReturnType<typeof useTasks>["state"], { status: "ready" }>;
  readonly controller: TasksController;
}): ReactElement {
  const { jobs, schedules } = state;
  const upcoming = jobs.filter((job) => job.status === "queued" || job.status === "scheduled");
  const running = jobs.filter(
    (job) => job.status === "running" || job.status === "awaiting_approval",
  );
  const failed = jobs.filter((job) => job.status === "failed");
  const recent = jobs
    .filter((job) => job.status === "succeeded" || job.status === "cancelled")
    .slice(0, RECENT_LIMIT);
  const row = (job: JobDto) => <JobRow key={job.id} job={job} controller={controller} />;
  return (
    <>
      <Section title="Upcoming" count={upcoming.length} empty="Nothing is waiting to run.">
        {upcoming.map(row)}
      </Section>
      <Section title="Running" count={running.length} empty="Nothing is running.">
        {running.map(row)}
      </Section>
      <Section title="Failed" count={failed.length} empty="Nothing has failed.">
        {failed.map(row)}
      </Section>
      <Section title="Recent" count={recent.length} empty="Nothing finished recently.">
        {recent.map(row)}
      </Section>
      <Section title="Schedules" count={schedules.length} empty="No reminders are scheduled.">
        {schedules.map((schedule) => (
          <ScheduleRow key={schedule.id} schedule={schedule} controller={controller} />
        ))}
      </Section>
      {state.hasMoreJobs ? <p className="muted">{MORE_NOTE}</p> : null}
    </>
  );
}
