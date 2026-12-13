-- What an adversary reported against a run's output, kept for measurement.
--
-- `adversary_findings` has one row per finding the review loop recorded (`finding_id` is its stable
-- `f<round>-<n>` id) and is removed with its run. `adversary_finding_daily_rollups` is the daily
-- aggregate per adversary model and agent that the workflow-run rollup sweep builds with the other
-- report rollups.
CREATE TABLE "adversary_findings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "run_id" UUID NOT NULL,
    "temporal_run_id" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "finding_id" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "line" INTEGER,
    "title" TEXT NOT NULL,
    "category" TEXT,
    "is_new" BOOLEAN NOT NULL DEFAULT true,
    "ruling" TEXT,
    "ruling_reason" TEXT,
    "verified" BOOLEAN,
    "delivered" BOOLEAN NOT NULL DEFAULT false,
    "human_acted_on" BOOLEAN NOT NULL DEFAULT false,
    "agent_key" TEXT NOT NULL,
    "agent_version" INTEGER,
    "adversary_model_spec" TEXT NOT NULL,
    "worker_model_spec" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "adversary_findings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "adversary_findings_run_id_temporal_run_id_finding_id_key"
  ON "adversary_findings"("run_id", "temporal_run_id", "finding_id");
CREATE INDEX "adversary_findings_run_id_idx" ON "adversary_findings"("run_id");
CREATE INDEX "adversary_findings_created_at_idx" ON "adversary_findings"("created_at");

ALTER TABLE "adversary_findings"
  ADD CONSTRAINT "adversary_findings_run_id_fkey"
  FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "adversary_finding_daily_rollups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "day" DATE NOT NULL,
    "bucket_version" INTEGER NOT NULL DEFAULT 4,
    "dimension_key" TEXT NOT NULL,
    "org_id" UUID,
    "team_id" UUID,
    "repo_id" UUID,
    "launched_by_id" UUID,
    "agent_key" TEXT NOT NULL,
    "adversary_model_spec" TEXT NOT NULL,
    "worker_model_spec" TEXT NOT NULL,
    "findings" INTEGER NOT NULL,
    "ruled" INTEGER NOT NULL,
    "fixed" INTEGER NOT NULL,
    "withdrawn" INTEGER NOT NULL,
    "verified_true" INTEGER NOT NULL,
    "verified_false" INTEGER NOT NULL,
    "human_acted_on" INTEGER NOT NULL,
    "delivered" INTEGER NOT NULL,
    "built_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "adversary_finding_daily_rollups_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "adversary_finding_daily_rollups_day_dimension_key_key"
  ON "adversary_finding_daily_rollups"("day", "dimension_key");
CREATE INDEX "adversary_finding_daily_rollups_day_idx"
  ON "adversary_finding_daily_rollups"("day");
CREATE INDEX "adversary_finding_daily_rollups_org_id_day_idx"
  ON "adversary_finding_daily_rollups"("org_id", "day");
CREATE INDEX "adversary_finding_daily_rollups_team_id_day_idx"
  ON "adversary_finding_daily_rollups"("team_id", "day");
CREATE INDEX "adversary_finding_daily_rollups_repo_id_day_idx"
  ON "adversary_finding_daily_rollups"("repo_id", "day");
CREATE INDEX "adversary_finding_daily_rollups_launched_by_id_day_idx"
  ON "adversary_finding_daily_rollups"("launched_by_id", "day");
