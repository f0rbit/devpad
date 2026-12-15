CREATE TABLE `project_release` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`installation_id` integer NOT NULL,
	`repo_id` integer NOT NULL,
	`tag` text NOT NULL,
	`name` text,
	`published_at` text NOT NULL,
	`target_commitish` text,
	`prerelease` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`installation_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_release_repo_tag_uniq` ON `project_release` (`repo_id`,`tag`);