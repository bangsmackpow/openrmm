ALTER TABLE `tenant_settings` ADD `require_script_approval` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `require_terminal_approval` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `require_remote_access_approval` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_scripts` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_terminal` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_remote_access` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_software` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_patches` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_vulnerabilities` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `tenant_settings` ADD `allow_technician_devices` integer DEFAULT 1 NOT NULL;