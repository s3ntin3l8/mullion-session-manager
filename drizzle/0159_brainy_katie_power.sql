ALTER TABLE `tasks` ADD `review_provider_limited_run_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `review_provider_reset_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `review_provider_retried_reset_at` integer;