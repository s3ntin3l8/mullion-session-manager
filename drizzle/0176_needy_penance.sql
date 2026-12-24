ALTER TABLE `tasks` ADD `auto_approve_hold` text;--> statement-breakpoint
CREATE TRIGGER `tasks_clear_auto_approve_hold`
AFTER UPDATE OF `status`, `last_review_verdict`, `last_review_verdict_at` ON `tasks`
WHEN OLD.`auto_approve_hold` IS NOT NULL AND (
	OLD.`status` IS NOT NEW.`status`
	OR OLD.`last_review_verdict` IS NOT NEW.`last_review_verdict`
	OR OLD.`last_review_verdict_at` IS NOT NEW.`last_review_verdict_at`
)
BEGIN
	UPDATE `tasks` SET `auto_approve_hold` = NULL WHERE `id` = NEW.`id`;
END;
