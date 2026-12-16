CREATE TABLE `review_sent_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`idempotency_key` text NOT NULL,
	`history` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_sent_history_key_unique` ON `review_sent_history` (`idempotency_key`);