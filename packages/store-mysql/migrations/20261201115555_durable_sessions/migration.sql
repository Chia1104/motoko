CREATE TABLE `agent_runtime_durable_entries` (
	`session` bigint NOT NULL,
	`seq` bigint NOT NULL,
	`entry` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	CONSTRAINT PRIMARY KEY(`session`,`seq`)
);
--> statement-breakpoint
CREATE TABLE `agent_runtime_durable_sessions` (
	`position` bigint AUTO_INCREMENT PRIMARY KEY,
	`scope_kind` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
	`scope_name` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
	`scope_key` binary(32) GENERATED ALWAYS AS (unhex(sha2(concat(`scope_kind`, x'00', `scope_name`), 256))) STORED NOT NULL,
	`id` varchar(760) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
	`request_id` varchar(760) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
	`version` bigint NOT NULL,
	`doc` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`commit_nonce` binary(16),
	CONSTRAINT `durable_sessions_id` UNIQUE INDEX(`scope_key`,`id`),
	CONSTRAINT `durable_sessions_request` UNIQUE INDEX(`scope_key`,`request_id`)
);
--> statement-breakpoint
ALTER TABLE `agent_runtime_durable_entries` ADD CONSTRAINT `durable_entries_session` FOREIGN KEY (`session`) REFERENCES `agent_runtime_durable_sessions`(`position`) ON DELETE CASCADE;