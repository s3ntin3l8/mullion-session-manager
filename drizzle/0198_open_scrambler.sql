ALTER TABLE `tasks` ADD `feature_mode` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TRIGGER `tasks_clear_feature_mode`
AFTER UPDATE OF `status` ON `tasks`
WHEN NEW.`status` = 'cancelled' AND NEW.`feature_mode` = 1
BEGIN
	UPDATE `tasks` SET `feature_mode` = 0 WHERE `id` = NEW.`id`;
END;
