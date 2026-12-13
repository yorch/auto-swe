import { resolveSetting } from '@auto-swe/shared/config';
import { prisma } from '@auto-swe/shared/db';
import { normalizeRunTitle, type RunTitleInput } from '@auto-swe/shared/lib/runTitle';
import { z } from 'zod';
import { persistActivityTrace } from '../lib/activityContext.js';
import { logWarn } from '../lib/activityLog.js';
import { AgentTracer } from '../lib/agentTracer.js';
import { resolveAgentSpec } from '../lib/config/agentSpec.js';
import type { ModelBackedAgentKey } from '../lib/config/types.js';
import {
  ownerOfConnection,
  ownerOfTeam,
  ownerOfUser,
  type SpendOwner,
  withSpendOwner,
} from '../lib/spendOwner.js';
import { traceTeamOfConnection, traceTeamOfTeam, withTraceTeam } from '../lib/traceTeam.js';
import { runAgent } from './runAgent.js';

/**
 * Title an agent run with the `runTitler` agent. An agent run has no label, so a list would show
 * its whole prompt; `RunTitleWorkflow` runs this once after the launch and the result lands in
 * `RunInput.generatedTitle`, which the database trigger that maintains `RunInput.title` falls back
 * to. A launch that carries a label is never titled (its label wins and the call would be wasted),
 * and a title already written is never replaced.
 *
 * Best-effort: it never throws. A missing credential, a refusal or a malformed answer leaves the
 * run untitled, and readers fall back to the prompt.
 */

const AGENT_KEY = 'runTitler';

/** Longest part of the prompt the agent is shown; a title never needs the rest. */
const TITLE_PROMPT_CHARS = 2000;

export const RunTitleSchema = z.object({
  /** Empty when the prompt does not say what the run is for. */
  title: z.string(),
});

export type NameAgentRunResult = 'named' | 'declined' | 'skipped' | 'failed';

async function ownerOfRunInput(run: {
  billingTeamId: string | null;
  connectionId: string | null;
  requestedById: string | null;
}): Promise<SpendOwner> {
  if (run.connectionId) {
    return ownerOfConnection(run.connectionId);
  }
  if (run.billingTeamId) {
    return ownerOfTeam(run.billingTeamId);
  }
  return run.requestedById ? ownerOfUser(run.requestedById) : {};
}

export async function nameAgentRun(input: RunTitleInput): Promise<NameAgentRunResult> {
  try {
    if (!(await resolveSetting('workflow.generateRunTitles'))) {
      return 'skipped';
    }
    const run = await prisma.runInput.findUnique({
      select: {
        billingTeamId: true,
        connectionId: true,
        description: true,
        requestedById: true,
        title: true,
      },
      where: { id: input.workRequestId },
    });
    const prompt = run?.description.trim() ?? '';
    // A title already there is a label or an earlier generated one; either wins.
    if (!run || run.title !== null || prompt === '') {
      return 'skipped';
    }
    const clipped =
      prompt.length <= TITLE_PROMPT_CHARS ? prompt : `${prompt.slice(0, TITLE_PROMPT_CHARS)}…`;

    const tracer = new AgentTracer();
    let title: string;
    // The title is the run's: its rows go to the team its repository or launch names, with no
    // fallback to the requester's teams (the run itself is attributed from these same facts).
    // Started beside the model call, and handled now so a failed lookup is never unhandled.
    const traceTeam = (
      run.connectionId
        ? traceTeamOfConnection(run.connectionId)
        : traceTeamOfTeam(run.billingTeamId)
    ).catch(() => null);
    // One lookup for the model call and the trace write; a failure is an unowned call.
    const owner = ownerOfRunInput(run).catch(() => ({}));
    try {
      const spec = await resolveAgentSpec({
        agentKey: AGENT_KEY as ModelBackedAgentKey,
        outputSchema: RunTitleSchema,
      });
      const result = await withSpendOwner(owner, () =>
        runAgent<z.infer<typeof RunTitleSchema>>(spec, `<prompt>\n${clipped}\n</prompt>`, {
          maxSteps: 1,
          spanName: 'llm.run_title',
          tracer,
        })
      );
      const parsed = RunTitleSchema.safeParse(result.object);
      if (!parsed.success) {
        throw new Error('the title did not match its schema');
      }
      title = normalizeRunTitle(parsed.data.title);
    } finally {
      // Inside the spend scope too: outside it the rows fall back to the `run-title-…` workflow,
      // which has no run, and carry no owner at all.
      await withSpendOwner(owner, () =>
        withTraceTeam(traceTeam, () => persistActivityTrace(tracer, AGENT_KEY))
      );
    }
    if (title === '') {
      return 'declined';
    }
    // Only an untitled run: a label or a title written while the model worked is kept.
    const written = await prisma.runInput.updateMany({
      data: { generatedTitle: title },
      where: { generatedTitle: null, id: input.workRequestId, title: null },
    });
    return written.count > 0 ? 'named' : 'skipped';
  } catch (err) {
    logWarn('[runTitle] could not title the run', {
      err: err instanceof Error ? err.message : String(err),
      workRequestId: input.workRequestId,
    });
    return 'failed';
  }
}
