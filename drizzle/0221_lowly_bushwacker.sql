CREATE TABLE `cli_releases` (
	`bin` text PRIMARY KEY NOT NULL,
	`version` text NOT NULL,
	`released_at` integer NOT NULL
);
