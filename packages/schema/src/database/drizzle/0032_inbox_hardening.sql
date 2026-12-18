DROP INDEX `task_issue_repo_number_uniq`;--> statement-breakpoint
ALTER TABLE `task_issue` ADD `filed_via` text;--> statement-breakpoint
CREATE UNIQUE INDEX `task_issue_active_repo_number_uniq` ON `task_issue` (`repo_id`,`number`) WHERE detached_at IS NULL;--> statement-breakpoint
CREATE INDEX `task_issue_repo_number_idx` ON `task_issue` (`repo_id`,`number`);--> statement-breakpoint
ALTER TABLE `github_installation` ADD `claimed_login` text;--> statement-breakpoint
ALTER TABLE `github_installation` ADD `membership_checked_at` text;--> statement-breakpoint
ALTER TABLE `github_repo_sync` ADD `private` integer;--> statement-breakpoint
ALTER TABLE `github_repo_sync` ADD `mirror_window_start` text;--> statement-breakpoint
ALTER TABLE `github_repo_sync` ADD `mirror_window_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `github_repo_sync` ADD `throttled_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `task_tag` ADD `added_via` text DEFAULT 'api' NOT NULL;