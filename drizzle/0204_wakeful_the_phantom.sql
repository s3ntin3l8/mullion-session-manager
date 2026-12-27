CREATE TABLE `task_parts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task_id` integer NOT NULL,
	`key` text NOT NULL,
	`title` text NOT NULL,
	`issue_number` integer,
	`state` text DEFAULT 'planned' NOT NULL,
	`session_id` integer,
	`branch` text,
	`pr_number` integer,
	`pr_url` text,
	`pr_title` text,
	`workflow_change` text,
	`workflow_approved_sha` text,
	`branch_deleted_at` integer,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `task_parts_task_key_idx` ON `task_parts` (`task_id`,`key`);--> statement-breakpoint
CREATE INDEX `task_parts_session_idx` ON `task_parts` (`session_id`);