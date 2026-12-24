ALTER TABLE `session_usage` ADD `ended_at` integer;--> statement-breakpoint
CREATE TRIGGER `session_usage_set_ended_at`
AFTER UPDATE OF `status` ON `sessions`
WHEN OLD.`status` = 'active' AND NEW.`status` <> 'active' AND NEW.`interrupted_at` IS NULL
BEGIN
	UPDATE `session_usage` SET `ended_at` = unixepoch() WHERE `session_id` = NEW.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `session_usage_clear_ended_at`
AFTER UPDATE OF `status` ON `sessions`
WHEN NEW.`status` = 'active'
BEGIN
	UPDATE `session_usage` SET `ended_at` = NULL WHERE `session_id` = NEW.`id`;
END;
