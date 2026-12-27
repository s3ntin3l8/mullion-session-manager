ALTER TABLE `task_parts` ADD `child_working` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `task_parts` ADD `slot_wait_since` integer;--> statement-breakpoint
ALTER TABLE `task_parts` ADD `slot_needs` text;--> statement-breakpoint
ALTER TABLE `task_parts` ADD `slot_offered_at` integer;--> statement-breakpoint
ALTER TABLE `task_parts` ADD `slot_offered_host_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `feature_worker_idle` integer DEFAULT false NOT NULL;