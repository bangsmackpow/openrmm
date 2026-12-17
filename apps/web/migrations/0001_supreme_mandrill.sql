CREATE TABLE `device_software` (
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`app_id` text NOT NULL,
	`target_version` text NOT NULL,
	`installed_version` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`progress` integer,
	`message` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`device_id`, `app_id`)
);
--> statement-breakpoint
CREATE INDEX `device_software_tenant_idx` ON `device_software` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `device_software_device_idx` ON `device_software` (`device_id`);--> statement-breakpoint
CREATE TABLE `software_releases` (
	`app_id` text PRIMARY KEY NOT NULL,
	`version` text NOT NULL,
	`download_url` text NOT NULL,
	`sha256` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO `software_releases` (`app_id`, `version`, `download_url`, `sha256`, `updated_at`) VALUES
	('chrome', '160.0.8195.45', 'https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi', NULL, '2026-12-17T00:00:00.000Z'),
	('firefox', '153.9.0esr', 'https://download-installer.cdn.mozilla.net/pub/firefox/releases/153.9.0esr/win64/en-US/Firefox%20Setup%20153.9.0esr.msi', NULL, '2026-12-17T00:00:00.000Z'),
	('powershell7', '7.7.1', 'https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-x64.zip', '8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48', '2026-12-17T00:00:00.000Z');
