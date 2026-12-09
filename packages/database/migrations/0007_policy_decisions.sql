-- 0007: policy decision on tool executions (P5-01, ADR-0037).
--
-- Forward-only: there is no down migration. The backup taken before this
-- migration is the way back (see migrate-database.ts).
--
-- What the policy engine decided about a call and why, as two closed codes. Never arguments,
-- paths or tool names: a reason code names a rule. Both columns are NULL for a call refused
-- before policy ran (unknown tool, invalid arguments, disabled, missing permission) and for
-- rows written before this migration, so existing rows stay valid and nothing is rewritten.
--
-- The decision and reason lists repeat the domain lists (a migration must not import code). A
-- test fails when one side changes without the other. A row is coherent when:
--   the reason is set exactly when the decision is set;
--   a decision other than 'allow' belongs to a 'rejected' row, because such a call never ran.
-- A reason belongs to one decision (the domain table POLICY_REASON_DECISION): the three lists
-- below are the reasons of 'allow', of 'require_approval' and of 'deny'. A row refused for
-- Not enforced here: that a 'policy_denied' row carries a decision. The repository contract
-- records such rows without one (and rows written before this migration have none), so the
-- application guarantees it: the policy step always sets the outcome, and the final guard refuses
-- a draft without an 'allow' outcome (ADR-0037).
-- SQLite cannot add a table-level CHECK to an existing table, so each rule is stated on the
-- column it constrains, and the repository and mapper check the rest.

ALTER TABLE tool_executions ADD COLUMN policy_decision TEXT NULL
  CHECK (policy_decision IS NULL OR policy_decision IN ('allow', 'require_approval', 'deny'));

ALTER TABLE tool_executions ADD COLUMN policy_reason TEXT NULL
  CHECK (
    (policy_reason IS NULL AND policy_decision IS NULL)
    OR (
      policy_reason IS NOT NULL AND policy_decision IS NOT NULL
      AND (
        (policy_decision = 'allow' AND policy_reason IN (
          'low_risk_allowed', 'medium_risk_allowed', 'override_allowed'
        ))
        OR (policy_decision = 'require_approval' AND policy_reason IN (
          'medium_risk_needs_approval', 'high_risk_needs_approval',
          'override_needs_approval', 'permission_needs_approval'
        ))
        OR (policy_decision = 'deny' AND policy_reason IN (
          'medium_risk_denied', 'high_risk_blocked', 'system_execute_denied',
          'tool_disabled', 'override_denied', 'permission_denied',
          'folder_not_allowed', 'folder_argument_invalid', 'policy_error'
        ))
      )
    )
  );
