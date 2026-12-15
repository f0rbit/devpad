CREATE TABLE `inbox_dismissal` (
	`user_id` text NOT NULL,
	`item_key` text NOT NULL,
	`dismissed_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inbox_dismissal_user_key_uniq` ON `inbox_dismissal` (`user_id`,`item_key`);