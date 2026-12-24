ALTER TABLE `tasks` ADD `base_conflict_repeats` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `base_conflict_repeat_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `base_conflict_repeat_turn_end` integer;