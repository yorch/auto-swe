-- A title a model wrote for a launch that carried no label.
--
-- An agent run has no label, so lists show the first line of its prompt. The `runTitler` agent
-- writes a short title after the launch; it cannot go into `request_payload.label`, because the
-- payload is the run's replay record (an idempotent replay compares it byte for byte, and a re-run
-- reuses it). It goes in its own column instead.
ALTER TABLE "run_inputs" ADD COLUMN "generated_title" TEXT;

-- `title` stays the one column every list, search and summary reads: the label when the launch
-- carried one, else the generated title. A label therefore always wins, and writing
-- `generated_title` is enough, because the trigger recomputes `title` on every update. `NULLIF`
-- keeps an empty generated title from standing in for no title at all.
CREATE OR REPLACE FUNCTION set_run_input_title() RETURNS trigger AS $$
BEGIN
  NEW."title" := COALESCE(
    run_input_title(NEW."request_payload"),
    left(NULLIF(btrim(NEW."generated_title"), ''), 200)
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
