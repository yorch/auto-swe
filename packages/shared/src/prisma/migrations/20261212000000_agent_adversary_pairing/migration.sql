-- An adversary paired with an agent version, and a model for a review preset.
--
-- `adversary_key` names a launchable agent that critiques this version's output;
-- `adversary_rounds` bounds the critique rounds (null = the default). Both are version fields and
-- are not inherited along `inherits_model_from`.
ALTER TABLE "agents" ADD COLUMN "adversary_key" TEXT,
ADD COLUMN "adversary_rounds" INTEGER;

ALTER TABLE "agents" ADD CONSTRAINT "agents_adversary_rounds_check"
  CHECK ("adversary_rounds" IS NULL OR "adversary_rounds" BETWEEN 1 AND 5);

-- The `<provider>/<model-id>` a review preset runs its reviewers on; null = the agent's own model.
ALTER TABLE "review_presets" ADD COLUMN "reviewer_model_spec" TEXT;
