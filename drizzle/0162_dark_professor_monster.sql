ALTER TABLE `hosts` ADD `max_concurrent_tasks` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `worker_host_id` text;