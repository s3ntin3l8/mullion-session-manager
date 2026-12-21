ALTER TABLE `tasks` ADD `ci_failure_kind` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `ci_failure_cause` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `ci_manual_rerun_head_sha` text;