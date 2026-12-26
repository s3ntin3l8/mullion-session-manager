ALTER TABLE `tasks` ADD `feature_stop_kind` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `feature_stop_note` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `feature_stop_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `feature_done_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `feature_prompted_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `feature_limit_until` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `feature_limit_seen_at` integer;--> statement-breakpoint
CREATE TRIGGER `tasks_clear_feature_waits`
AFTER UPDATE OF `status` ON `tasks`
WHEN OLD.`status` = 'in_progress' AND NEW.`status` <> 'in_progress' AND NEW.`feature_mode` = 1
BEGIN
	UPDATE `tasks` SET
		`feature_stop_kind` = NULL,
		`feature_stop_note` = NULL,
		`feature_stop_at` = NULL,
		`feature_done_at` = NULL,
		`feature_limit_until` = NULL,
		`feature_limit_seen_at` = NULL,
		`needs_human_reason` = CASE WHEN `needs_human_reason` = 'feature-stop' THEN NULL ELSE `needs_human_reason` END
	WHERE `id` = NEW.`id`;
END;
