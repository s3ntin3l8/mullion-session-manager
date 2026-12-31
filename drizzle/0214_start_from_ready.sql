-- `queued_at` on a `ready` row now means "a person started this". Leftovers of
-- earlier claims on rows already in Ready must not count.
UPDATE `tasks` SET `queued_at` = NULL WHERE `status` = 'ready';--> statement-breakpoint
-- Queued rows wait in Ready from now on, marked, with branch and resume kept.
UPDATE `tasks` SET `status` = 'ready', `queued_at` = coalesce(`queued_at`, unixepoch())
WHERE `status` = 'claimed' AND `session_id` IS NULL;--> statement-breakpoint
-- One that already has its session is running.
UPDATE `tasks` SET `status` = 'in_progress' WHERE `status` = 'claimed';--> statement-breakpoint
-- A move into Ready that does not set the mark drops an old one. A start that
-- is given back (no session yet) keeps it.
CREATE TRIGGER `tasks_clear_start_mark`
AFTER UPDATE OF `status` ON `tasks`
WHEN NEW.`status` = 'ready' AND OLD.`status` <> 'ready' AND NEW.`queued_at` IS OLD.`queued_at`
	AND NOT (OLD.`status` = 'in_progress' AND OLD.`session_id` IS NULL)
BEGIN
	UPDATE `tasks` SET `queued_at` = NULL WHERE `id` = NEW.`id`;
END;
