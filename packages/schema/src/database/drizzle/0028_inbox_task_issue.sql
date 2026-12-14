CREATE TABLE `github_installation` (
	`installation_id` integer PRIMARY KEY NOT NULL,
	`user_id` text,
	`account_id` integer NOT NULL,
	`account_login` text NOT NULL,
	`account_type` text NOT NULL,
	`repository_selection` text NOT NULL,
	`permissions` text NOT NULL,
	`suspended_at` text,
	`claimed_at` text,
	`deleted_at` text,
	`rate_remaining` integer,
	`rate_limit` integer,
	`rate_reset_at` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `github_installation_user_id_idx` ON `github_installation` (`user_id`);--> statement-breakpoint
CREATE TABLE `github_repo_sync` (
	`repo_id` integer PRIMARY KEY NOT NULL,
	`installation_id` integer NOT NULL,
	`repo` text NOT NULL,
	`project_id` text,
	`etag` text,
	`since` text,
	`backfilled_at` text,
	`backfill_page` integer,
	`last_reconciled_at` text,
	`removed_at` text,
	`open_count` integer,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`installation_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `github_repo_sync_reconcile_idx` ON `github_repo_sync` (`installation_id`,`last_reconciled_at`);--> statement-breakpoint
CREATE TABLE `task_issue` (
	`task_id` text PRIMARY KEY NOT NULL,
	`installation_id` integer NOT NULL,
	`repo_id` integer NOT NULL,
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`url` text NOT NULL,
	`node_id` text NOT NULL,
	`state` text NOT NULL,
	`state_reason` text,
	`labels` text NOT NULL,
	`author_login` text,
	`author_association` text,
	`comments` integer DEFAULT 0 NOT NULL,
	`gh_updated_at` text,
	`detached_at` text,
	`complete_on` text DEFAULT 'closed' NOT NULL,
	`synced_at` text NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `task`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`installation_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `task_issue_repo_number_uniq` ON `task_issue` (`repo_id`,`number`);