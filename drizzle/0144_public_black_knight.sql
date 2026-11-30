ALTER TABLE `tasks` ADD `post_approve_ci_fix_head_sha` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `post_approve_ci_fix_attempts` integer DEFAULT 0 NOT NULL;