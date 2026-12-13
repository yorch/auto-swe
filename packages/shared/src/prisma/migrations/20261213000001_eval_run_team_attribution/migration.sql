-- The team an offline eval run is attributed to for governance, and the eval run a runless trace
-- row was written by. Neither is spend attribution: a trace's spend stays with `team_id`.
-- Runs and rows that predate these columns stay null.
-- AlterTable
ALTER TABLE "eval_runs" ADD COLUMN     "attributed_team_id" UUID;

-- AlterTable
ALTER TABLE "agent_traces" ADD COLUMN     "eval_run_id" UUID;

-- CreateIndex
CREATE INDEX "eval_runs_attributed_team_id_started_at_idx" ON "eval_runs"("attributed_team_id", "started_at");

-- CreateIndex
CREATE INDEX "agent_traces_eval_run_id_idx" ON "agent_traces"("eval_run_id");

-- AddForeignKey
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_attributed_team_id_fkey" FOREIGN KEY ("attributed_team_id") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_traces" ADD CONSTRAINT "agent_traces_eval_run_id_fkey" FOREIGN KEY ("eval_run_id") REFERENCES "eval_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

