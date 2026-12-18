ALTER TABLE `sessions` ADD `watch_pr` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `watch_pr_wakes` integer DEFAULT 0 NOT NULL;