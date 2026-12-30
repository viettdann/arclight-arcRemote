CREATE TABLE `deploys` (
	`project_path` text PRIMARY KEY NOT NULL,
	`cwd` text NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`exit_code` integer
);
