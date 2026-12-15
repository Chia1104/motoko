ALTER TABLE `motoko_durable_sessions` ADD `import_claim` boolean;--> statement-breakpoint
CREATE UNIQUE INDEX `durable_sessions_import` ON `motoko_durable_sessions` (`scope_key`,`import_claim`);