DROP INDEX `metric_samples_tenant_ts_idx`;--> statement-breakpoint
DROP INDEX `metric_samples_ts_idx`;--> statement-breakpoint
ALTER TABLE `jobs` ADD `output_r2_key` text;