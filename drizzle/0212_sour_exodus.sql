ALTER TABLE `tasks` DROP COLUMN `suggestions_rapid_exits`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `suggestions_seed_prompt`;--> statement-breakpoint
-- A suggestions round that had already returned to review at upgrade still holds
-- the verdict on the head before it: clear the review so a fresh one runs.
UPDATE `tasks` SET `review_session_id` = NULL, `review_findings_ingested_session_id` = NULL, `review_seed_delivered` = NULL, `review_spawn_claimed_at` = NULL, `review_run_id` = NULL, `review_run_dispatched_at` = NULL, `review_run_head_sha` = NULL, `review_run_ingested_id` = NULL, `review_provider_limited_run_id` = NULL, `review_provider_limited_session_id` = NULL, `approval_carried_at` = NULL WHERE `status` = 'reviewing' AND `last_auto_return_reason` = 'suggestions' AND `approval_carried_at` IS NOT NULL;
