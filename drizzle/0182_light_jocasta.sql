ALTER TABLE `tasks` ADD `placed_by_hand` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `do_next_at` integer;
--> statement-breakpoint
CREATE TRIGGER `tasks_clear_queue_marks`
AFTER UPDATE OF `status` ON `tasks`
WHEN OLD.`status` IS NOT NEW.`status` AND (OLD.`placed_by_hand` = 1 OR OLD.`do_next_at` IS NOT NULL)
BEGIN
	UPDATE `tasks` SET
		`placed_by_hand` = 0,
		`do_next_at` = CASE
			WHEN NEW.`status` IN ('reviewing', 'done', 'failed', 'cancelled', 'backlog') THEN NULL
			ELSE `do_next_at`
		END
	WHERE `id` = NEW.`id`;
END;
