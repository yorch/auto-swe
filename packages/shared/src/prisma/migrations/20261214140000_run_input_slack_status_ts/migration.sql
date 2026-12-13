-- An agent run started from Slack records the `ts` of the status message the gateway posted, so
-- the worker can edit that message in place with the run's final status and pull request link.
-- Nullable, no default: every existing request, and every request not started from Slack, has none.
ALTER TABLE "run_inputs" ADD COLUMN "slack_status_ts" TEXT;
