CREATE TABLE `library_stats` (
	`user_id` text PRIMARY KEY NOT NULL,
	`items` integer DEFAULT 0 NOT NULL,
	`unread` integer DEFAULT 0 NOT NULL,
	`archived` integer DEFAULT 0 NOT NULL,
	`favorites` integer DEFAULT 0 NOT NULL,
	`articles` integer DEFAULT 0 NOT NULL,
	`pdfs` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
