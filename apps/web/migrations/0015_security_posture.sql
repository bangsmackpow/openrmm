CREATE TABLE `approval_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`action` text NOT NULL,
	`payload_json` text NOT NULL,
	`reason` text,
	`requested_by` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`decided_by` text,
	`decided_at` text,
	`decision_note` text,
	`executed_at` text,
	`result_json` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `approval_requests_tenant_status_idx` ON `approval_requests` (`tenant_id`,`status`);--> statement-breakpoint
CREATE INDEX `approval_requests_tenant_created_idx` ON `approval_requests` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `tenant_settings` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`alert_email_to` text,
	`alert_min_severity` text DEFAULT 'info' NOT NULL,
	`notify_security_alerts` integer DEFAULT 1 NOT NULL,
	`require_two_factor` integer DEFAULT 0 NOT NULL,
	`require_uninstall_approval` integer DEFAULT 0 NOT NULL,
	`patch_deadline_days` integer DEFAULT 14 NOT NULL,
	`vulnerability_sla_days` integer DEFAULT 7 NOT NULL,
	`updated_by` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `workflow_status` text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `workflow_updated_by` text;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `workflow_updated_at` text;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `workflow_note` text;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `patch_operation_id` text;--> statement-breakpoint
ALTER TABLE `patch_policies` ADD `maintenance_days` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `patch_policies` ADD `maintenance_start_minute` integer;--> statement-breakpoint
ALTER TABLE `patch_policies` ADD `maintenance_end_minute` integer;--> statement-breakpoint
ALTER TABLE `patch_policies` ADD `maintenance_timezone` text DEFAULT 'UTC' NOT NULL;--> statement-breakpoint
ALTER TABLE `patch_policies` ADD `deadline_days` integer DEFAULT 0 NOT NULL;