CREATE TABLE `custom_scripts` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`script` text NOT NULL,
	`engine` text DEFAULT 'auto' NOT NULL,
	`timeout_seconds` integer DEFAULT 120 NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `custom_scripts_tenant_name_uq` ON `custom_scripts` (`tenant_id`,`name`);--> statement-breakpoint
CREATE INDEX `custom_scripts_tenant_idx` ON `custom_scripts` (`tenant_id`);--> statement-breakpoint
ALTER TABLE `devices` ADD `lan_ip` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `wan_ip` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `wan_ip_updated_at` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `cancel_requested_at` text;