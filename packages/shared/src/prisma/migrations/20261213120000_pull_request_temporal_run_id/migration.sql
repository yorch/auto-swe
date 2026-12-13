-- The Temporal run id of the execution that opened a pull request.
--
-- An agent run writes it when it opens its draft pull request. A pull-request feedback follow-up
-- reproduces the agent rows (`workflow_runs.agent_resolutions`), runtimes and plugin versions of
-- that execution only, so a later execution that reuses the workflow id is never mistaken for it.
-- NULL for rows written before the column existed; their follow-ups behave as before.
ALTER TABLE "pull_requests" ADD COLUMN "temporal_run_id" TEXT;
