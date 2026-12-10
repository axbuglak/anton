import { createRedactor } from "@anton/agent-runtime";
import type { Clock } from "@anton/domain";
import type { FastifyInstance } from "fastify";
import { TEST_ACCESS_POLICY } from "../app/access-policy.test-support.js";
import { buildApp } from "../app/build-app.js";
import { createPinoLogger } from "../logging/create-logger.js";
import { createApprovalQueries } from "./approval-queries.js";
import type { Session } from "./approval-rig.test-support.js";

/** Test-only: the real approval routes over a rig session. */
export function createApprovalRoutesTestApp(session: Session, clock: Clock): FastifyInstance {
  const repositories = session.services.repositories;
  return buildApp({
    loggerInstance: createPinoLogger({ level: "silent", secretValues: [] }),
    version: "test",
    now: () => Date.now(),
    access: TEST_ACCESS_POLICY,
    approvalApi: {
      useCases: session.useCases,
      approvals: repositories.approvals,
      clock,
      queries: createApprovalQueries({
        approvals: repositories.approvals,
        runs: repositories.runs,
        messages: repositories.messages,
        catalog: session.registry,
        redact: createRedactor({ literals: [] }),
        clock,
      }),
    },
  });
}
