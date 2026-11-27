CREATE TABLE `meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`path` text NOT NULL,
	`name` text NOT NULL,
	`last_opened_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_path_unique` ON `projects` (`path`);--> statement-breakpoint
CREATE TABLE `thinking_summaries` (
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`block_index` integer NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`session_id`, `message_id`, `block_index`)
);
--> statement-breakpoint
CREATE TABLE `web_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`permission_mode` text NOT NULL,
	`model` text,
	`last_write_ms` integer,
	`created_at` integer NOT NULL
);
