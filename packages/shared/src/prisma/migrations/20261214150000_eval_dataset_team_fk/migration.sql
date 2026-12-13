-- A dataset's team becomes a foreign key. A team_id naming no team (a team hard-deleted while the
-- column was a bare uuid) is cleared first so the constraint can be added: the dataset keeps its
-- scope, and a TEAM dataset with no team charges nobody, as one created without a team does.
UPDATE "eval_datasets" AS d
SET "team_id" = NULL
WHERE d."team_id" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "teams" AS t WHERE t."id" = d."team_id");

-- AddForeignKey
ALTER TABLE "eval_datasets" ADD CONSTRAINT "eval_datasets_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;
