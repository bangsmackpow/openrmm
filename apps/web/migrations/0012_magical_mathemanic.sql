CREATE TABLE `device_group_memberships` (
	`group_id` text NOT NULL,
	`device_id` text NOT NULL,
	`tenant_id` text NOT NULL,
	`added_by` text,
	`added_at` text NOT NULL,
	PRIMARY KEY(`group_id`, `device_id`)
);
--> statement-breakpoint
CREATE INDEX `device_group_memberships_tenant_idx` ON `device_group_memberships` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `device_group_memberships_device_idx` ON `device_group_memberships` (`device_id`);--> statement-breakpoint
CREATE TABLE `device_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`kind` text DEFAULT 'static' NOT NULL,
	`rules_json` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_groups_tenant_name_uq` ON `device_groups` (`tenant_id`,`name`);--> statement-breakpoint
CREATE INDEX `device_groups_tenant_idx` ON `device_groups` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `device_notes` (
	`device_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`notes` text NOT NULL,
	`updated_by` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `device_notes_tenant_idx` ON `device_notes` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `sites` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sites_tenant_name_uq` ON `sites` (`tenant_id`,`name`);--> statement-breakpoint
CREATE INDEX `sites_tenant_idx` ON `sites` (`tenant_id`);--> statement-breakpoint
ALTER TABLE `devices` ADD `site_id` text;--> statement-breakpoint
CREATE INDEX `devices_tenant_site_idx` ON `devices` (`tenant_id`,`site_id`);