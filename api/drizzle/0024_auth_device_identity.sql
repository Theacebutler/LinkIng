CREATE TABLE `devices_table` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`userId` integer NOT NULL,
	`secretHash` text NOT NULL,
	`label` text DEFAULT 'Unknown' NOT NULL,
	`userAgent` text,
	`createdAt` text NOT NULL,
	`lastSeenAt` text NOT NULL,
	`revokedAt` text,
	FOREIGN KEY (`userId`) REFERENCES `users_table`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `devices_table_secretHash_unique` ON `devices_table` (`secretHash`);--> statement-breakpoint
CREATE TABLE `refresh_tokens_table` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`jtiHash` text NOT NULL,
	`userId` integer NOT NULL,
	`familyId` text NOT NULL,
	`deviceId` integer,
	`deviceInfo` text DEFAULT 'Unknown' NOT NULL,
	`createdAt` text NOT NULL,
	`expiresAt` text NOT NULL,
	`revokedAt` text,
	`replacedByJtiHash` text,
	FOREIGN KEY (`userId`) REFERENCES `users_table`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`deviceId`) REFERENCES `devices_table`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `refresh_tokens_table_jtiHash_unique` ON `refresh_tokens_table` (`jtiHash`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
UPDATE `users_table` SET `googleOauthId` = NULL WHERE `googleOauthId` IS NOT NULL AND `id` NOT IN (SELECT MIN(`id`) FROM `users_table` GROUP BY `googleOauthId`);--> statement-breakpoint
UPDATE `users_table` SET `key` = lower(hex(randomblob(16))) WHERE `id` NOT IN (SELECT MIN(`id`) FROM `users_table` GROUP BY `key`);--> statement-breakpoint
CREATE TABLE `__new_users_table` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`googleOauthId` text,
	`email` text,
	`kind` text DEFAULT 'password' NOT NULL,
	`key` text NOT NULL,
	`username` text NOT NULL,
	`password` text,
	`createdAt` text
);
--> statement-breakpoint
INSERT INTO `__new_users_table`("id", "googleOauthId", "email", "kind", "key", "username", "password", "createdAt") SELECT "id", CAST("googleOauthId" AS TEXT), NULL, CASE WHEN "googleOauthId" IS NOT NULL THEN 'google' ELSE 'password' END, "key", "username", "password", "createdAt" FROM `users_table`;--> statement-breakpoint
DROP TABLE `users_table`;--> statement-breakpoint
ALTER TABLE `__new_users_table` RENAME TO `users_table`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `users_table_googleOauthId_unique` ON `users_table` (`googleOauthId`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_table_username_unique` ON `users_table` (`username`);