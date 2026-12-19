CREATE TABLE `report_schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`report_type` text DEFAULT 'all' NOT NULL,
	`frequency` text DEFAULT 'weekly' NOT NULL,
	`weekday` integer DEFAULT 1 NOT NULL,
	`hour_utc` integer DEFAULT 6 NOT NULL,
	`minute_utc` integer DEFAULT 0 NOT NULL,
	`recipient_emails` text,
	`enabled` integer DEFAULT 1 NOT NULL,
	`last_attempt_at` text,
	`last_run_at` text,
	`last_status` text,
	`last_error` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `report_schedules_tenant_idx` ON `report_schedules` (`tenant_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `report_schedules_tenant_name_uq` ON `report_schedules` (`tenant_id`,`name`);--> statement-breakpoint
CREATE TABLE `system_ticks` (
	`tick_name` text PRIMARY KEY NOT NULL,
	`last_started_at` text NOT NULL,
	`last_finished_at` text,
	`last_status` text DEFAULT 'running' NOT NULL,
	`last_duration_ms` integer,
	`last_summary_json` text,
	`last_error` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `device_software` ADD `rollout_delay_hours` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `device_software` ADD `rollout_not_before_at` text;--> statement-breakpoint
ALTER TABLE `software_policies` ADD `rollout_delay_hours` integer DEFAULT 0 NOT NULL;