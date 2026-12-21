CREATE TABLE `software_package_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`package_id` text NOT NULL,
	`version` text NOT NULL,
	`installer_type` text NOT NULL,
	`install_args` text DEFAULT '' NOT NULL,
	`sha256` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`original_file_name` text NOT NULL,
	`r2_key` text NOT NULL,
	`detected_framework` text,
	`suggested_args` text,
	`created_by` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `software_package_versions_package_version_uq` ON `software_package_versions` (`package_id`,`version`);--> statement-breakpoint
CREATE UNIQUE INDEX `software_package_versions_r2_key_uq` ON `software_package_versions` (`r2_key`);--> statement-breakpoint
CREATE INDEX `software_package_versions_tenant_idx` ON `software_package_versions` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `software_package_versions_package_idx` ON `software_package_versions` (`package_id`);--> statement-breakpoint
CREATE TABLE `software_packages` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`publisher` text,
	`description` text,
	`detection_name` text NOT NULL,
	`signer_contains` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `software_packages_tenant_idx` ON `software_packages` (`tenant_id`);