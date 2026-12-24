ALTER TABLE `tasks` ADD `connection_retry_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `connection_retry_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `connection_lost_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `connection_lost_detail` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `connection_retry_pending` integer DEFAULT false NOT NULL;