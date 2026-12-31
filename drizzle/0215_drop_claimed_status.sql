-- The status `claimed` no longer exists. 0214 moved every such row, but a build
-- from before it can have written more since (a rollback). The `+ 1` changes
-- `queued_at`, so 0214's trigger keeps the start mark.
UPDATE `tasks` SET `status` = 'ready', `queued_at` = coalesce(`queued_at`, unixepoch()) + 1
WHERE `status` = 'claimed' AND `session_id` IS NULL;--> statement-breakpoint
UPDATE `tasks` SET `status` = 'in_progress' WHERE `status` = 'claimed';
