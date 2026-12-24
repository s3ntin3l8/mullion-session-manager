CREATE TABLE `collected_nits` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`task_id` integer NOT NULL,
	`pr_number` integer,
	`pr_url` text,
	`file` text,
	`line` integer,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL,
	`sweep_issue_number` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `collected_nits_project_idx` ON `collected_nits` (`project_id`);--> statement-breakpoint
CREATE INDEX `collected_nits_task_idx` ON `collected_nits` (`task_id`);