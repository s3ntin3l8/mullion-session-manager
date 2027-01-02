ALTER TABLE `tasks` DROP COLUMN `rebase_attempts`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `rebase_started_at`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `rebase_spawn_head_sha`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `rebase_spawn_base_sha`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `rebase_aborted_attempts`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `rebase_push_contained_base_tip`;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `rebase_interrupted_by`;