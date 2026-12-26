ALTER TABLE `tasks` ADD `round_owes_commit` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `worker_last_message` text;