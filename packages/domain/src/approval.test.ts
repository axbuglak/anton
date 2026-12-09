import { describe, expect, it } from "vitest";
import {
  APPROVAL_ACTORS,
  APPROVAL_DECISION_STATUS,
  APPROVAL_DECISIONS,
  APPROVAL_STATUSES,
  APPROVAL_TRANSITIONS,
  IllegalApprovalTransitionError,
  OPEN_APPROVAL_STATUSES,
  assertApprovalTransition,
  isAllowedApprovalTransition,
  isOpenApprovalStatus,
} from "./approval.js";

describe("approval state machine", () => {
  it("lists exactly the six statuses of the spec", () => {
    expect([...APPROVAL_STATUSES]).toEqual([
      "pending",
      "approved",
      "rejected",
      "expired",
      "revoked",
      "consumed",
    ]);
  });

  it("allows exactly the documented transitions and no others", () => {
    const allowed: [string, string][] = [
      ["pending", "approved"],
      ["pending", "rejected"],
      ["pending", "expired"],
      ["pending", "revoked"],
      ["approved", "expired"],
      ["approved", "revoked"],
      ["approved", "consumed"],
    ];
    const found: [string, string][] = [];
    for (const from of APPROVAL_STATUSES) {
      for (const to of APPROVAL_STATUSES) {
        if (isAllowedApprovalTransition(from, to)) found.push([from, to]);
      }
    }
    const sort = (pairs: [string, string][]): string[] =>
      pairs.map((pair) => pair.join(">")).sort();
    expect(sort(found)).toEqual(sort(allowed));
  });

  it.each(["rejected", "expired", "revoked", "consumed"] as const)("%s is final", (status) => {
    expect(APPROVAL_TRANSITIONS[status]).toEqual([]);
    expect(isOpenApprovalStatus(status)).toBe(false);
    expect(() => {
      assertApprovalTransition(status, "approved");
    }).toThrow(IllegalApprovalTransitionError);
  });

  it("cannot skip approval: pending never goes straight to consumed", () => {
    expect(isAllowedApprovalTransition("pending", "consumed")).toBe(false);
  });

  it("keeps the open list equal to the statuses that can still change", () => {
    expect([...OPEN_APPROVAL_STATUSES]).toEqual(
      APPROVAL_STATUSES.filter((status) => APPROVAL_TRANSITIONS[status].length > 0),
    );
  });

  it("maps each decision to a status the table allows from pending", () => {
    for (const decision of APPROVAL_DECISIONS) {
      expect(isAllowedApprovalTransition("pending", APPROVAL_DECISION_STATUS[decision])).toBe(true);
    }
  });

  it("has one closed actor, and no actor the model could name", () => {
    expect([...APPROVAL_ACTORS]).toEqual(["user"]);
  });
});
