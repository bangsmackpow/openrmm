CREATE TABLE `third_party_advisories` (
	`product_key` text NOT NULL,
	`cve_number` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`severity` text,
	`base_score` real,
	`published_at` text,
	`modified_at` text,
	`advisory_url` text,
	`ranges_json` text DEFAULT '{}' NOT NULL,
	`references_json` text DEFAULT '[]' NOT NULL,
	`synced_at` text NOT NULL,
	PRIMARY KEY(`product_key`, `cve_number`)
);
--> statement-breakpoint
CREATE INDEX `third_party_advisories_product_idx` ON `third_party_advisories` (`product_key`);--> statement-breakpoint
CREATE TABLE `third_party_sync_state` (
	`product_key` text PRIMARY KEY NOT NULL,
	`synced_at` text NOT NULL,
	`details_json` text
);
--> statement-breakpoint
DROP INDEX `device_vulnerabilities_device_cve_uq`;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `finding_type` text DEFAULT 'os' NOT NULL;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `product_key` text DEFAULT 'windows-os' NOT NULL;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `app_id` text;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `vendor` text;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `installed_version` text;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `fixed_version` text;--> statement-breakpoint
ALTER TABLE `device_vulnerabilities` ADD `remediation_ref` text;--> statement-breakpoint
CREATE UNIQUE INDEX `device_vulnerabilities_device_finding_uq` ON `device_vulnerabilities` (`device_id`,`finding_type`,`product_key`,`cve_number`);--> statement-breakpoint
CREATE INDEX `device_vulnerabilities_tenant_type_status_idx` ON `device_vulnerabilities` (`tenant_id`,`finding_type`,`status`);