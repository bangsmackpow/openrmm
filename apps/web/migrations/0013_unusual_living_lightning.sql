CREATE TABLE `patch_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text,
	`enabled` integer DEFAULT 1 NOT NULL,
	`precedence` integer DEFAULT 100 NOT NULL,
	`deferral_days` integer DEFAULT 0 NOT NULL,
	`update_scope` text DEFAULT 'security_critical' NOT NULL,
	`reboot_mode` text DEFAULT 'never' NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `patch_policies_tenant_idx` ON `patch_policies` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `software_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`app_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `software_policies_tenant_idx` ON `software_policies` (`tenant_id`);--> statement-breakpoint
ALTER TABLE `device_software` ADD `source` text DEFAULT 'manual' NOT NULL;