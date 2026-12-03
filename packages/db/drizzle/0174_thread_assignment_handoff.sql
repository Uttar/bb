CREATE TABLE `thread_assignment_handoffs` (
	`source_thread_id` text PRIMARY KEY NOT NULL,
	`successor_thread_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`project_id` text NOT NULL,
	`request_id` text NOT NULL,
	`permission_mode` text NOT NULL,
	`request_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`released_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `thread_assignment_handoffs_successor_thread_id_unique` ON `thread_assignment_handoffs` (`successor_thread_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `thread_assignment_handoffs_active_environment_idx` ON `thread_assignment_handoffs` (`environment_id`) WHERE "thread_assignment_handoffs"."released_at" IS NULL;