CREATE TABLE `device_file_transfers` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`direction` text NOT NULL,
	`file_name` text NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`sha256` text,
	`r2_key` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`message` text,
	`requested_by` text NOT NULL,
	`expires_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`dispatched_at` text,
	`started_at` text,
	`completed_at` text
);
--> statement-breakpoint
CREATE INDEX `device_file_transfers_tenant_created_idx` ON `device_file_transfers` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `device_file_transfers_device_created_idx` ON `device_file_transfers` (`device_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `device_file_transfers_status_idx` ON `device_file_transfers` (`status`);--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_file_transfer` integer DEFAULT 1 NOT NULL;