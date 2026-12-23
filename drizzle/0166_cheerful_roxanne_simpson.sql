CREATE TABLE `session_handoffs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` integer NOT NULL,
	`host_id` text NOT NULL,
	`repo_cwd` text NOT NULL,
	`branch` text NOT NULL,
	`worktree_path` text,
	`session_id` integer,
	`state` text DEFAULT 'pending' NOT NULL,
	`settle_at` integer NOT NULL
);
