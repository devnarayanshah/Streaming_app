DROP INDEX "streams_channel_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "stream_keys_one_active_idx" ON "stream_keys" USING btree ("channel_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "streams_channel_unique_idx" ON "streams" USING btree ("channel_id");