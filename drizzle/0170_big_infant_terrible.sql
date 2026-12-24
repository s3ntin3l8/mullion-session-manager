CREATE TABLE `session_usage` (
	`session_id` integer PRIMARY KEY NOT NULL,
	`task_id` integer,
	`role` text NOT NULL,
	`round_reason` text NOT NULL,
	`agent` text NOT NULL,
	`model` text,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`cache_creation_input_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cursor` text,
	`updated_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `session_usage_task_idx` ON `session_usage` (`task_id`);