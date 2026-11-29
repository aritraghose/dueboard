ALTER TABLE "user_settings" DROP CONSTRAINT "user_settings_tibo_model";--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "tibo_model_family" text DEFAULT 'gemini' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_settings" DROP COLUMN "tibo_model";--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_tibo_model_family" CHECK ("tibo_model_family" in ('gemini', 'claude', 'gpt', 'muse', 'thinking-machines'));