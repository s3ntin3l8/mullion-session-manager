CREATE TABLE `session_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text DEFAULT 'agent' NOT NULL,
	`from_session_id` integer,
	`from_label` text,
	`target_session_id` integer NOT NULL,
	`text` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`finished_at` integer,
	`not_before` integer
);
--> statement-breakpoint
CREATE INDEX `session_messages_status_idx` ON `session_messages` (`status`);--> statement-breakpoint
CREATE INDEX `session_messages_target_idx` ON `session_messages` (`target_session_id`,`status`);