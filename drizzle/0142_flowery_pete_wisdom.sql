ALTER TABLE `tasks` ADD `ci_cancelled_rerun_head_sha` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `ci_cancelled_rerun_count` integer DEFAULT 0 NOT NULL;