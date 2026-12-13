-- Opt-in grounding of an agent version's paired adversary. Each is a version field, off by
-- default, and meaningful only with `adversary_key` set (the agent library refuses one without it):
-- `adversary_run_tests` runs the repository's test command on a review copy of each round's change
-- before the review, `adversary_tools` gives the adversary read-only file tools over that copy, and
-- `adversary_verify` confirms each CRITICAL or HIGH finding with one more call.
ALTER TABLE "agents" ADD COLUMN "adversary_run_tests" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "adversary_tools" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "adversary_verify" BOOLEAN NOT NULL DEFAULT false;
