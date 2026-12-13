-- A weaker human-acted-on mark (path only) beside the line-matched one, and an updated_at
-- column so the rollup sweep can find a run's day that changed after it was built.
ALTER TABLE "adversary_findings"
  ADD COLUMN "human_acted_on_file" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX "adversary_findings_updated_at_idx" ON "adversary_findings"("updated_at");

ALTER TABLE "adversary_finding_daily_rollups"
  ADD COLUMN "human_acted_on_file" INTEGER NOT NULL DEFAULT 0;
