import { describe, expect, it } from "vitest";
import { RepositoryError } from "./repository-errors.js";
import {
  IllegalRunTransitionError,
  RECONCILED_RUN_STATUSES,
  RUN_STATUSES,
  RUN_TRANSITIONS,
  TERMINAL_RUN_STATUSES,
  TRANSIENT_RUN_STATUSES,
  assertRunTransition,
  isAllowedRunTransition,
  isFailureStatus,
  isRunStatus,
  isTerminalRunStatus,
  isTransientRunStatus,
  type RunStatus,
} from "./run.js";

// Written by hand on purpose: it is the specification, and RUN_TRANSITIONS is checked against it.
const LEGAL_EDGES: readonly (readonly [RunStatus, RunStatus])[] = [
  ["received", "context_building"],
  ["received", "failed"],
  ["received", "cancelled"],
  ["received", "interrupted"],
  ["context_building", "model_running"],
  ["context_building", "failed"],
  ["context_building", "cancelled"],
  ["context_building", "interrupted"],
  ["model_running", "tool_policy_check"],
  ["model_running", "completed"],
  ["model_running", "failed"],
  ["model_running", "cancelled"],
  ["model_running", "interrupted"],
  ["tool_policy_check", "awaiting_approval"],
  ["tool_policy_check", "tool_running"],
  ["tool_policy_check", "continuing_model"],
  ["tool_policy_check", "failed"],
  ["tool_policy_check", "cancelled"],
  ["tool_policy_check", "interrupted"],
  ["awaiting_approval", "tool_running"],
  ["awaiting_approval", "continuing_model"],
  ["awaiting_approval", "failed"],
  ["awaiting_approval", "cancelled"],
  ["awaiting_approval", "interrupted"],
  // P5-03: a call in a round needs the user's approval, so the run pauses (ADR-0039).
  ["tool_running", "awaiting_approval"],
  ["tool_running", "continuing_model"],
  ["tool_running", "failed"],
  ["tool_running", "cancelled"],
  ["tool_running", "interrupted"],
  ["continuing_model", "tool_policy_check"],
  ["continuing_model", "completed"],
  ["continuing_model", "failed"],
  ["continuing_model", "cancelled"],
  ["continuing_model", "interrupted"],
];

const TRANSIENT: readonly RunStatus[] = [
  "received",
  "context_building",
  "model_running",
  "tool_policy_check",
  "awaiting_approval",
  "tool_running",
  "continuing_model",
];
const TERMINAL: readonly RunStatus[] = ["completed", "failed", "cancelled", "interrupted"];

const ALL_PAIRS = RUN_STATUSES.flatMap((from) => RUN_STATUSES.map((to) => [from, to] as const));

function isLegal(from: RunStatus, to: RunStatus): boolean {
  return LEGAL_EDGES.some(([legalFrom, legalTo]) => legalFrom === from && legalTo === to);
}

function reachableFrom(start: RunStatus): Set<RunStatus> {
  const seen = new Set<RunStatus>();
  const pending: RunStatus[] = [start];
  while (pending.length > 0) {
    const current = pending.pop() as RunStatus;
    for (const next of RUN_TRANSITIONS[current]) {
      if (!seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return seen;
}

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("run status lists", () => {
  it("has the eleven statuses, split into seven transient and four terminal", () => {
    expect(RUN_STATUSES).toHaveLength(11);
    expect([...TRANSIENT_RUN_STATUSES]).toEqual(TRANSIENT);
    expect([...TERMINAL_RUN_STATUSES]).toEqual(TERMINAL);
    expect(new Set([...TRANSIENT, ...TERMINAL])).toEqual(new Set(RUN_STATUSES));
  });

  it("lists exactly the 34 legal edges the test spells out", () => {
    expect(LEGAL_EDGES).toHaveLength(34);
    expect(new Set(LEGAL_EDGES.map(([from, to]) => `${from}>${to}`)).size).toBe(34);
    expect(RUN_STATUSES.flatMap((from) => RUN_TRANSITIONS[from])).toHaveLength(34);
  });

  it("has a table entry for every status", () => {
    expect(Object.keys(RUN_TRANSITIONS).sort()).toEqual([...RUN_STATUSES].sort());
  });
});

describe("restart reconciliation set", () => {
  it("is every transient status except the one that waits for a person", () => {
    expect([...RECONCILED_RUN_STATUSES]).toEqual(
      TRANSIENT.filter((status) => status !== "awaiting_approval"),
    );
  });
});

describe("transition table, every pair", () => {
  it.each(ALL_PAIRS)("%s -> %s", (from, to) => {
    const legal = isLegal(from, to);

    expect(isAllowedRunTransition(from, to)).toBe(legal);
    if (legal) {
      expect(() => {
        assertRunTransition(from, to);
      }).not.toThrow();
    } else {
      const error = errorOf(() => {
        assertRunTransition(from, to);
      });
      expect(error).toBeInstanceOf(IllegalRunTransitionError);
    }
  });
});

describe("transition table invariants", () => {
  it("has no self loops", () => {
    for (const status of RUN_STATUSES) {
      expect(isAllowedRunTransition(status, status)).toBe(false);
    }
  });

  it("lets nothing leave a terminal status", () => {
    for (const status of TERMINAL) {
      expect(RUN_TRANSITIONS[status]).toEqual([]);
    }
  });

  it("lets every transient status reach a terminal one", () => {
    for (const status of TRANSIENT) {
      expect(TERMINAL.some((terminal) => reachableFrom(status).has(terminal))).toBe(true);
    }
  });

  it("reaches every status from received", () => {
    expect(reachableFrom("received")).toEqual(
      new Set(RUN_STATUSES.filter((s) => s !== "received")),
    );
  });

  it("completes only from model_running and continuing_model", () => {
    const sources = RUN_STATUSES.filter((from) => isAllowedRunTransition(from, "completed"));

    expect(sources).toEqual(["model_running", "continuing_model"]);
  });

  it.each(["failed", "cancelled", "interrupted"] as const)(
    "reaches %s from every transient status and from no terminal one",
    (target) => {
      for (const status of TRANSIENT) {
        expect(isAllowedRunTransition(status, target)).toBe(true);
      }
      for (const status of TERMINAL) {
        expect(isAllowedRunTransition(status, target)).toBe(false);
      }
    },
  );

  it("never goes back to received", () => {
    for (const status of RUN_STATUSES) {
      expect(isAllowedRunTransition(status, "received")).toBe(false);
    }
  });
});

describe("status predicates", () => {
  it("recognizes statuses and nothing else", () => {
    for (const status of RUN_STATUSES) {
      expect(isRunStatus(status)).toBe(true);
    }
    for (const value of ["paused", "", null, undefined, 5, {}]) {
      expect(isRunStatus(value)).toBe(false);
    }
  });

  it("splits transient and terminal without overlap", () => {
    for (const status of RUN_STATUSES) {
      expect(isTransientRunStatus(status)).toBe(!isTerminalRunStatus(status));
    }
  });

  it("treats failed and interrupted as the failure statuses", () => {
    expect(RUN_STATUSES.filter(isFailureStatus)).toEqual(["failed", "interrupted"]);
  });
});

describe("IllegalRunTransitionError", () => {
  it("carries a fixed text and the two enum values", () => {
    const error = errorOf(() => {
      assertRunTransition("completed", "received");
    });

    expect(error).toBeInstanceOf(IllegalRunTransitionError);
    expect(error).toBeInstanceOf(RepositoryError);
    expect(error).toMatchObject({
      code: "illegal_run_transition",
      from: "completed",
      to: "received",
      message: "The run status change is not allowed.",
    });
  });

  it("gives every illegal pair the same text, so the message cannot carry caller content", () => {
    const texts = new Set(
      ALL_PAIRS.filter(([from, to]) => !isLegal(from, to)).map(
        ([from, to]) =>
          (
            errorOf(() => {
              assertRunTransition(from, to);
            }) as Error
          ).message,
      ),
    );

    expect([...texts]).toEqual(["The run status change is not allowed."]);
  });
});
