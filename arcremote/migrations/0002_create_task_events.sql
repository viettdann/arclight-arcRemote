CREATE TABLE `task_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` text NOT NULL,
	`task_id` text NOT NULL,
	`subtype` text NOT NULL,
	`message` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `task_events_session_id_idx` ON `task_events` (`session_id`);