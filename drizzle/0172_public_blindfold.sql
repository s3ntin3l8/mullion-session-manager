CREATE TABLE `task_issue_origins` (
	`issue_url` text PRIMARY KEY NOT NULL,
	`origin_task_id` integer NOT NULL,
	`reported_at` integer NOT NULL,
	FOREIGN KEY (`origin_task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `tasks` ADD `approved_via` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `origin_task_id` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `proposal_lint_findings` text;