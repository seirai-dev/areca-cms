CREATE TABLE "asset_retired_file" (
	"id" text PRIMARY KEY NOT NULL,
	"asset_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"storage_key" text NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "asset_retired_file_storage_key_unique" UNIQUE("storage_key")
);
--> statement-breakpoint
CREATE TABLE "image_optimization_job" (
	"id" text PRIMARY KEY NOT NULL,
	"asset_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"run_id" text,
	"lane" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"before_size" integer,
	"after_size" integer,
	"before_width" integer,
	"before_height" integer,
	"after_width" integer,
	"after_height" integer,
	"error" text,
	"skip_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "image_optimization_run" (
	"id" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"scope" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "image_optimizer_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"upload_enabled" boolean DEFAULT true NOT NULL,
	"max_edge" integer DEFAULT 1920 NOT NULL,
	"quality" integer DEFAULT 80 NOT NULL,
	"small_scale_percent" integer DEFAULT 0 NOT NULL,
	"upload_concurrency" integer DEFAULT 1 NOT NULL,
	"library_concurrency" integer DEFAULT 2 NOT NULL,
	"library_paused" boolean DEFAULT false NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "original_storage_key" text;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "original_mime_type" text;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "original_size" integer;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "original_width" integer;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "original_height" integer;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "optimization_status" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "optimization_keep_original" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "optimized_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "optimization_result" jsonb;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "image_optimization_disabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "asset_retired_file" ADD CONSTRAINT "asset_retired_file_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_retired_file" ADD CONSTRAINT "asset_retired_file_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_optimization_job" ADD CONSTRAINT "image_optimization_job_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_optimization_job" ADD CONSTRAINT "image_optimization_job_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_optimization_job" ADD CONSTRAINT "image_optimization_job_run_id_image_optimization_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."image_optimization_run"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_optimization_run" ADD CONSTRAINT "image_optimization_run_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_optimizer_settings" ADD CONSTRAINT "image_optimizer_settings_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asset_retired_file_asset_idx" ON "asset_retired_file" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "asset_retired_file_checked_idx" ON "asset_retired_file" USING btree ("last_checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "image_optimization_job_open_asset_unique" ON "image_optimization_job" USING btree ("asset_id") WHERE "image_optimization_job"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "image_optimization_job_claim_idx" ON "image_optimization_job" USING btree ("lane","next_attempt_at") WHERE "image_optimization_job"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "image_optimization_job_running_idx" ON "image_optimization_job" USING btree ("lane","lease_until") WHERE "image_optimization_job"."status" = 'running';--> statement-breakpoint
CREATE INDEX "image_optimization_job_finished_idx" ON "image_optimization_job" USING btree ("status","finished_at");--> statement-breakpoint
CREATE INDEX "image_optimization_job_run_idx" ON "image_optimization_job" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "image_optimization_job_organization_idx" ON "image_optimization_job" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "image_optimization_run_created_idx" ON "image_optimization_run" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "asset_original_storage_key_idx" ON "asset" USING btree ("original_storage_key") WHERE "asset"."original_storage_key" is not null;