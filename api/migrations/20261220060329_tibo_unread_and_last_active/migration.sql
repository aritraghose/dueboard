ALTER TABLE "user_settings" ADD COLUMN "tibo_unread" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "last_active_at" timestamp with time zone;