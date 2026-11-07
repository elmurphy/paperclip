CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_ctx_pcissue_idx" ON "heartbeat_runs" USING btree ("company_id",(("context_snapshot" -> 'paperclipIssue') ->> 'id'));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_ctx_recovery_created_idx" ON "heartbeat_runs" USING btree ("company_id",("context_snapshot" ->> 'recoveryActionId'),"created_at" DESC);