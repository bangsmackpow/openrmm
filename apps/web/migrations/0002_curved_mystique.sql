CREATE TABLE `alert_counters` (
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`rule_key` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`last_ts` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`device_id`, `rule_key`)
);
--> statement-breakpoint
CREATE TABLE `alerts` (
	`fingerprint` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`rule_key` text NOT NULL,
	`severity` text NOT NULL,
	`title` text NOT NULL,
	`detail` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`opened_at` text NOT NULL,
	`resolved_at` text,
	`last_notified_at` text,
	`notify_error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `alerts_tenant_status_idx` ON `alerts` (`tenant_id`,`status`);--> statement-breakpoint
CREATE INDEX `alerts_device_idx` ON `alerts` (`device_id`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`ts` text NOT NULL,
	`channel` text NOT NULL,
	`provider` text NOT NULL,
	`event_id` integer NOT NULL,
	`level` integer NOT NULL,
	`record_id` integer NOT NULL,
	`message` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_device_channel_record_uq` ON `events` (`device_id`,`channel`,`record_id`);--> statement-breakpoint
CREATE INDEX `events_tenant_ts_idx` ON `events` (`tenant_id`,`ts`);--> statement-breakpoint
CREATE INDEX `events_ts_idx` ON `events` (`ts`);--> statement-breakpoint
CREATE TABLE `metric_samples` (
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`ts` text NOT NULL,
	`cpu_percent` real NOT NULL,
	`memory_total_bytes` integer NOT NULL,
	`memory_available_bytes` integer NOT NULL,
	`disks_json` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`device_id`, `ts`)
);
--> statement-breakpoint
CREATE INDEX `metric_samples_tenant_ts_idx` ON `metric_samples` (`tenant_id`,`ts`);--> statement-breakpoint
CREATE INDEX `metric_samples_ts_idx` ON `metric_samples` (`ts`);