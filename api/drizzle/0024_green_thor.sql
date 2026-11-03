PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_users_table` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`googleOauthId` integer,
	`key` text DEFAULT '7dfd899b-f2fa-4d2b-92da-6b25624a0d19' NOT NULL,
	`username` text NOT NULL,
	`password` text NOT NULL,
	`role` text DEFAULT 'user',
	`createdAt` text DEFAULT '2026-11-03T00:32:24.268Z'
);
--> statement-breakpoint
INSERT INTO `__new_users_table`("id", "googleOauthId", "key", "username", "password", "role", "createdAt") SELECT "id", "googleOauthId", "key", "username", "password", "role", "createdAt" FROM `users_table`;--> statement-breakpoint
DROP TABLE `users_table`;--> statement-breakpoint
ALTER TABLE `__new_users_table` RENAME TO `users_table`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `users_table_username_unique` ON `users_table` (`username`);