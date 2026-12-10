CREATE TABLE `transcripts` (
	`id` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL,
	`bookmarkId` text NOT NULL,
	`provider` text,
	`language` text,
	`text` text NOT NULL,
	`segments` text,
	`durationSecs` integer,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bookmarkId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `transcripts_userId_idx` ON `transcripts` (`userId`);--> statement-breakpoint
CREATE UNIQUE INDEX `transcripts_bookmarkId_unique` ON `transcripts` (`bookmarkId`);--> statement-breakpoint
CREATE TABLE `videoDownloadTask` (
	`id` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL,
	`bookmarkId` text NOT NULL,
	`url` text NOT NULL,
	`awemeId` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`agentId` text,
	`error` text,
	`ossUrl` text,
	`assetId` text,
	`sizeBytes` integer,
	`durationSecs` integer,
	`createdAt` integer NOT NULL,
	`claimedAt` integer,
	`completedAt` integer,
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bookmarkId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `videoDownloadTasks_bookmarkId_idx` ON `videoDownloadTask` (`bookmarkId`);--> statement-breakpoint
CREATE INDEX `videoDownloadTasks_userId_status_idx` ON `videoDownloadTask` (`userId`,`status`,`createdAt`);