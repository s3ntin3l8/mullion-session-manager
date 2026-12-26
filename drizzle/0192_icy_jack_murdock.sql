ALTER TABLE `tasks` ADD `ahead_hold_started_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `ahead_hold_ended_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `ahead_hold_task_id` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `ahead_hold_note` text;