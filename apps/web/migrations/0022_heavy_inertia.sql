CREATE TABLE `device_maintenance_windows` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`reason` text,
	`starts_at` text NOT NULL,
	`ends_at` text NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `device_maintenance_tenant_device_idx` ON `device_maintenance_windows` (`tenant_id`,`device_id`,`ends_at`);--> statement-breakpoint
CREATE TABLE `metric_hourly_rollups` (
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`hour_start` text NOT NULL,
	`samples` integer NOT NULL,
	`cpu_avg` real NOT NULL,
	`cpu_min` real NOT NULL,
	`cpu_max` real NOT NULL,
	`memory_used_avg_percent` real NOT NULL,
	`memory_used_max_percent` real NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`device_id`, `hour_start`)
);
--> statement-breakpoint
CREATE INDEX `metric_hourly_rollups_tenant_hour_idx` ON `metric_hourly_rollups` (`tenant_id`,`hour_start`);--> statement-breakpoint
CREATE TABLE `monitoring_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`target` text NOT NULL,
	`expected` text DEFAULT '' NOT NULL,
	`severity` text DEFAULT 'warning' NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `monitoring_checks_tenant_idx` ON `monitoring_checks` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `monitoring_checks_device_idx` ON `monitoring_checks` (`device_id`);