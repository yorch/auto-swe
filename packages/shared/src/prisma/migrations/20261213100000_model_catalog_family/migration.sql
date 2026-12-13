-- The family a catalog model belongs to (claude, gpt, gemini, ...), used only to warn when an
-- adversary reviews on the same family as the agent it checks. Null = derived from the spec.
ALTER TABLE "model_catalog_entries" ADD COLUMN "family" TEXT;

-- Built-in rows are seeded from code; give the ones already present their family.
UPDATE "model_catalog_entries" SET "family" = 'claude' WHERE "is_built_in" AND "provider" = 'anthropic' AND "family" IS NULL;
UPDATE "model_catalog_entries" SET "family" = 'gpt' WHERE "is_built_in" AND "provider" = 'openai' AND "family" IS NULL;
UPDATE "model_catalog_entries" SET "family" = 'gemini' WHERE "is_built_in" AND "provider" = 'google' AND "family" IS NULL;
