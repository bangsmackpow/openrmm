CREATE TABLE `remote_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`requested_by` text NOT NULL,
	`status` text DEFAULT 'requested' NOT NULL,
	`server_token_hash` text NOT NULL,
	`expires_at` text NOT NULL,
	`created_at` text NOT NULL,
	`started_at` text,
	`ended_at` text,
	`ended_reason` text
);
--> statement-breakpoint
CREATE INDEX `remote_sessions_tenant_created_idx` ON `remote_sessions` (`tenant_id`,`created_at`);