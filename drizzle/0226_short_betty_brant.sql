CREATE TABLE `project_checkouts` (
	`project_id` integer NOT NULL,
	`host_id` text NOT NULL,
	`cwd` text,
	`added_by` text NOT NULL,
	PRIMARY KEY(`project_id`, `host_id`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- The old maps are free text. A broken document, a wrong type, an empty path, a
-- host that no longer exists (foreign keys are off here) and the project's own
-- host are left out. OR REPLACE: a repeated key keeps its last value, like JSON.parse.
INSERT OR REPLACE INTO `project_checkouts` (`project_id`, `host_id`, `cwd`, `added_by`)
SELECT p.`id`, h.`id`, m.`value`, 'user'
FROM `projects` p
CROSS JOIN json_each(CASE WHEN json_valid(p.`host_cwds`) THEN p.`host_cwds` END) m
CROSS JOIN `hosts` h ON h.`id` = m.`key`
WHERE typeof(m.`key`) = 'text' AND m.`type` = 'text'
  AND trim(m.`value`, char(9, 10, 11, 12, 13, 32)) <> '' AND h.`id` <> p.`host_id`
ORDER BY p.`id`, m.`id`;
--> statement-breakpoint
CREATE TEMP TABLE `checkout_notes` AS
SELECT p.`id` AS `project_id`, l.`key` AS `list`, h.`id` AS `host_id`
FROM `projects` p
CROSS JOIN json_each(CASE WHEN json_valid(p.`host_cwds_meta`) THEN p.`host_cwds_meta` END) l
CROSS JOIN json_each(CASE WHEN l.`type` = 'array' THEN l.`value` END) n
CROSS JOIN `hosts` h ON h.`id` = n.`value`
WHERE typeof(l.`key`) = 'text' AND n.`type` = 'text' AND h.`id` <> p.`host_id`;
--> statement-breakpoint
UPDATE `project_checkouts` SET `added_by` = n.`list`
FROM (
  SELECT `project_id`, `host_id`, max(`list`) AS `list` FROM `checkout_notes`
  WHERE `list` IN ('auto', 'managed') GROUP BY `project_id`, `host_id`
) n
WHERE n.`project_id` = `project_checkouts`.`project_id` AND n.`host_id` = `project_checkouts`.`host_id`;
--> statement-breakpoint
-- A removed host: a row without a folder. A stored folder wins, as it did before.
INSERT OR IGNORE INTO `project_checkouts` (`project_id`, `host_id`, `cwd`, `added_by`)
SELECT `project_id`, `host_id`, NULL, 'user' FROM `checkout_notes` WHERE `list` = 'declined';
--> statement-breakpoint
DROP TABLE `checkout_notes`;
--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `host_cwds`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `pre_provision`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `host_cwds_meta`;