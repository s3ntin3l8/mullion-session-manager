CREATE TABLE `epic_marks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`repo` text NOT NULL,
	`issue_number` integer NOT NULL,
	`marked_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `epic_marks_epic_idx` ON `epic_marks` (`repo`,`issue_number`);--> statement-breakpoint
ALTER TABLE `projects` ADD `priority` text;