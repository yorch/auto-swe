-- The team a runless trace row belongs to for governance (its team's security feed). Not spend
-- attribution: a trace's spend stays with `team_id`. Rows that predate the column stay null.
-- AlterTable
ALTER TABLE "agent_traces" ADD COLUMN     "attributed_team_id" UUID;

-- CreateIndex
CREATE INDEX "agent_traces_attributed_team_id_created_at_idx" ON "agent_traces"("attributed_team_id", "created_at");

-- AddForeignKey
ALTER TABLE "agent_traces" ADD CONSTRAINT "agent_traces_attributed_team_id_fkey" FOREIGN KEY ("attributed_team_id") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;

