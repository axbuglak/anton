import { ApiError } from "@anton/api-client";
import type { JobDto, ScheduleDto } from "@anton/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import { ACTION_FAILED, DONE_NOTE, GENERIC_ACTION_FAILED, REFRESH_FAILED } from "./task-text.js";

const JOB_PAGE = 100;

export type TasksState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | {
      readonly status: "ready";
      readonly jobs: readonly JobDto[];
      readonly schedules: readonly ScheduleDto[];
      readonly hasMoreJobs: boolean;
    };

export interface TasksController {
  readonly state: TasksState;
  /** A fixed text after a failed action (an alert). */
  readonly note: string | null;
  /** A fixed text after an accepted action (the polite status region). */
  readonly success: string | null;
  /** The key of the action in flight, e.g. `retry:job_1`. */
  readonly busy: string | null;
  cancel(jobId: string): void;
  retry(jobId: string): void;
  pause(scheduleId: string): void;
  resume(scheduleId: string): void;
  reload(): void;
}

function noteOf(error: unknown): string {
  if (error instanceof ApiError) return ACTION_FAILED[error.code] ?? GENERIC_ACTION_FAILED;
  return GENERIC_ACTION_FAILED;
}

/**
 * Loads jobs and schedules and runs the four actions. No optimistic update: the screen changes
 * only from a server answer, one action at a time (guarded synchronously, so a double click
 * sends one). After any answer the lists are read again, so a refusal shows the real state.
 */
export function useTasks(): TasksController {
  const api = useApiClient();
  const [state, setState] = useState<TasksState>({ status: "loading" });
  const [note, setNote] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const generation = useRef(0);

  const load = useCallback(async (): Promise<boolean> => {
    const mine = ++generation.current;
    try {
      const [jobs, schedules] = await Promise.all([
        api.listJobs({ limit: JOB_PAGE }),
        api.listSchedules(),
      ]);
      if (mine !== generation.current) return false;
      setState({
        status: "ready",
        jobs: jobs.items,
        schedules: schedules.items,
        hasMoreJobs: jobs.hasMore,
      });
      return true;
    } catch {
      if (mine === generation.current) {
        setState((current) => (current.status === "ready" ? current : { status: "failed" }));
      }
      return false;
    }
  }, [api]);

  useEffect(() => {
    void load();
    return () => {
      generation.current += 1;
    };
  }, [load]);

  const run = useCallback(
    (key: string, action: () => Promise<unknown>): void => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(key);
      setNote(null);
      setSuccess(null);
      let accepted = false;
      void action()
        .then(() => {
          accepted = true;
        })
        .catch((error: unknown) => {
          setNote(noteOf(error));
        })
        .then(() => load())
        .then((refreshed) => {
          if (!refreshed) setNote(REFRESH_FAILED);
          else if (accepted) setSuccess(DONE_NOTE);
        })
        .finally(() => {
          busyRef.current = false;
          setBusy(null);
        });
    },
    [load],
  );

  return {
    state,
    note,
    success,
    busy,
    cancel: (id) => {
      run(`cancel:${id}`, () => api.cancelJob(id));
    },
    retry: (id) => {
      run(`retry:${id}`, () => api.retryJob(id));
    },
    pause: (id) => {
      run(`pause:${id}`, () => api.pauseSchedule(id));
    },
    resume: (id) => {
      run(`resume:${id}`, () => api.resumeSchedule(id));
    },
    reload: () => {
      void load();
    },
  };
}
