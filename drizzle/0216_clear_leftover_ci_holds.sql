-- A CI or code-scanning hold is now lifted only on a `reviewing` task, and
-- approval clears it. Rows that left review earlier would keep it for good.
UPDATE `tasks` SET `needs_human_reason` = NULL, `ci_hold_note` = NULL, `ci_blocker_issue` = NULL,
  `ci_failure_kind` = NULL, `ci_failure_cause` = NULL
WHERE `status` <> 'reviewing'
  AND `needs_human_reason` IN ('ci-unfixable', 'ci-still-red', 'ci-cancelled', 'code-scanning-alerts');
