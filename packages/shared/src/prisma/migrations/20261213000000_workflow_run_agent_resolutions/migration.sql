-- The Agent row each agent key resolved to in a run, recorded at first use.
--
-- `agent_resolutions` is `{ agentKey: { id, scope, version } }`, written compare-and-set the first
-- time the run resolves each key. A follow-up of an agent run resolves its original run's rows by
-- id from here; null for runs created before the column existed.
ALTER TABLE "workflow_runs" ADD COLUMN "agent_resolutions" JSONB;
