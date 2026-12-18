CREATE TABLE `device_patch_status` (
	`device_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`state` text DEFAULT 'ok' NOT NULL,
	`error` text,
	`source` text DEFAULT 'scheduled' NOT NULL,
	`scanned_at` text,
	`uploaded_at` text,
	`os_caption` text,
	`os_build` text,
	`reboot_required` integer DEFAULT 0 NOT NULL,
	`reboot_scheduled_at` text,
	`missing_count` integer DEFAULT 0 NOT NULL,
	`security_count` integer DEFAULT 0 NOT NULL,
	`critical_count` integer DEFAULT 0 NOT NULL,
	`driver_count` integer DEFAULT 0 NOT NULL,
	`other_count` integer DEFAULT 0 NOT NULL,
	`missing_json` text DEFAULT '[]' NOT NULL,
	`recent_installed_json` text DEFAULT '[]' NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `device_patch_status_tenant_idx` ON `device_patch_status` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `patch_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`requested_by` text,
	`action` text DEFAULT 'install' NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`scheduled_for` text,
	`reboot_mode` text DEFAULT 'never' NOT NULL,
	`targets_json` text DEFAULT '[]' NOT NULL,
	`stage` text,
	`progress` integer,
	`results_json` text,
	`message` text,
	`error` text,
	`reboot_required` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`dispatched_at` text,
	`started_at` text,
	`completed_at` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `patch_operations_tenant_created_idx` ON `patch_operations` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `patch_operations_device_created_idx` ON `patch_operations` (`device_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `patch_operations_status_scheduled_idx` ON `patch_operations` (`status`,`scheduled_for`);