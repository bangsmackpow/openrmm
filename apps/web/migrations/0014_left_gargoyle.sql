CREATE TABLE `device_software_inventory` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`registry_scope` text NOT NULL,
	`registry_key` text NOT NULL,
	`display_name` text NOT NULL,
	`display_version` text,
	`publisher` text,
	`install_date` text,
	`estimated_size_kb` integer,
	`install_location` text,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_software_inventory_device_key_uq` ON `device_software_inventory` (`device_id`,`registry_scope`,`registry_key`);--> statement-breakpoint
CREATE INDEX `device_software_inventory_tenant_idx` ON `device_software_inventory` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `device_software_inventory_device_name_idx` ON `device_software_inventory` (`device_id`,`display_name`);--> statement-breakpoint
CREATE TABLE `device_software_scans` (
	`device_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`state` text DEFAULT 'ok' NOT NULL,
	`error` text,
	`source` text DEFAULT 'scheduled' NOT NULL,
	`scanned_at` text,
	`uploaded_at` text,
	`item_count` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `device_software_scans_tenant_idx` ON `device_software_scans` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `device_vulnerabilities` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`cve_number` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`severity` text,
	`base_score` real,
	`impact` text,
	`exploited` text,
	`publicly_disclosed` text,
	`release_number` text NOT NULL,
	`product_name` text,
	`installed_build` text,
	`fixed_build` text,
	`kb_articles_json` text DEFAULT '[]' NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`detected_at` text NOT NULL,
	`resolved_at` text,
	`last_evaluated_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_vulnerabilities_device_cve_uq` ON `device_vulnerabilities` (`device_id`,`cve_number`);--> statement-breakpoint
CREATE INDEX `device_vulnerabilities_tenant_status_idx` ON `device_vulnerabilities` (`tenant_id`,`status`);--> statement-breakpoint
CREATE INDEX `device_vulnerabilities_device_idx` ON `device_vulnerabilities` (`device_id`);--> statement-breakpoint
CREATE INDEX `device_vulnerabilities_severity_idx` ON `device_vulnerabilities` (`severity`);--> statement-breakpoint
CREATE TABLE `device_vulnerability_status` (
	`device_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`release_number` text,
	`product_name` text,
	`installed_build` text,
	`status` text DEFAULT 'pending_sync' NOT NULL,
	`open_count` integer DEFAULT 0 NOT NULL,
	`critical_count` integer DEFAULT 0 NOT NULL,
	`important_count` integer DEFAULT 0 NOT NULL,
	`evaluated_at` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `device_vulnerability_status_tenant_idx` ON `device_vulnerability_status` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `software_uninstall_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`inventory_id` text NOT NULL,
	`registry_scope` text NOT NULL,
	`registry_key` text NOT NULL,
	`display_name` text NOT NULL,
	`display_version` text,
	`publisher` text,
	`requested_by` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`stage` text,
	`message` text,
	`removed` integer DEFAULT 0 NOT NULL,
	`reboot_required` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`dispatched_at` text,
	`started_at` text,
	`completed_at` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `software_uninstall_ops_tenant_created_idx` ON `software_uninstall_operations` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `software_uninstall_ops_device_created_idx` ON `software_uninstall_operations` (`device_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `software_uninstall_ops_status_idx` ON `software_uninstall_operations` (`status`);--> statement-breakpoint
CREATE TABLE `vuln_advisories` (
	`release_number` text NOT NULL,
	`cve_number` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`severity` text,
	`base_score` real,
	`impact` text,
	`exploited` text,
	`publicly_disclosed` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`release_number`, `cve_number`)
);
--> statement-breakpoint
CREATE INDEX `vuln_advisories_release_idx` ON `vuln_advisories` (`release_number`);--> statement-breakpoint
CREATE TABLE `vuln_affected_products` (
	`id` text PRIMARY KEY NOT NULL,
	`release_number` text NOT NULL,
	`product_name` text NOT NULL,
	`cve_number` text NOT NULL,
	`architecture` text,
	`base_product_version` text,
	`severity` text,
	`kb_articles_json` text DEFAULT '[]' NOT NULL,
	`synced_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `vuln_affected_release_product_idx` ON `vuln_affected_products` (`release_number`,`product_name`);--> statement-breakpoint
CREATE INDEX `vuln_affected_cve_idx` ON `vuln_affected_products` (`cve_number`);--> statement-breakpoint
CREATE TABLE `vuln_sync_state` (
	`scope` text PRIMARY KEY NOT NULL,
	`synced_at` text NOT NULL,
	`details_json` text
);
