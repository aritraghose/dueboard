CREATE TABLE "tibo_changes" (
	"user_id" text,
	"key" text,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tibo_changes_pkey" PRIMARY KEY("user_id","key"),
	CONSTRAINT "tibo_changes_key_length" CHECK (char_length("key") between 1 and 256)
);
--> statement-breakpoint
CREATE INDEX "tibo_changes_created_at_idx" ON "tibo_changes" ("created_at");