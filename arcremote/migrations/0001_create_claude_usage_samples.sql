CREATE TABLE `claude_usage_samples` (
	`checked_at` integer PRIMARY KEY NOT NULL,
	`five_hour_percent` real,
	`five_hour_resets_at` integer,
	`weekly_percent` real,
	`weekly_resets_at` integer
);
