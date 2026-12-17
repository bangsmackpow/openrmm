CREATE TABLE `device_health` (
	`device_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`ts` text NOT NULL,
	`cpu_percent` real NOT NULL,
	`memory_total_bytes` integer NOT NULL,
	`memory_available_bytes` integer NOT NULL,
	`disks_json` text DEFAULT '[]' NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `metric_rollups` (
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`bucket_start` text NOT NULL,
	`samples` integer NOT NULL,
	`cpu_avg` real NOT NULL,
	`cpu_min` real NOT NULL,
	`cpu_max` real NOT NULL,
	`memory_used_avg_percent` real NOT NULL,
	`memory_used_max_percent` real NOT NULL,
	`disks_json` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`device_id`, `bucket_start`)
);
--> statement-breakpoint
CREATE TABLE `monitoring_policies` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`policy_json` text NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `alerts` ADD `evidence_json` text;