-- The agent an agent version's verifier pass runs, instead of the paired adversary itself. A
-- version field like the pairing, null by default (the adversary verifies its own findings), and
-- meaningful only with `adversary_key` set and `adversary_verify` on (the agent library refuses it
-- otherwise).
ALTER TABLE "agents" ADD COLUMN "adversary_verifier_key" TEXT;
