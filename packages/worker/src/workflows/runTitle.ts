import type { RunTitleInput } from '@auto-swe/shared/lib/runTitle';
import { proxyActivities } from '@temporalio/workflow';
import type * as activitiesType from '../activities/index.js';
import { T_2M } from './proxyOptions.js';

/**
 * RunTitleWorkflow — title an agent run from its prompt after it launches. The gateway starts it
 * under `run-title-<workRequestId>`; a second start for the same request joins it. One activity,
 * not retried: it never throws, and a run it could not title keeps showing its prompt.
 *
 * V8-isolate rule: only `import type` from external packages / activities; runtime imports come
 * from `@temporalio/workflow` and the activity proxy.
 */
const { nameAgentRun } = proxyActivities<Pick<typeof activitiesType, 'nameAgentRun'>>({
  retry: { maximumAttempts: 1 },
  startToCloseTimeout: T_2M,
});

export async function RunTitleWorkflow(input: RunTitleInput): Promise<void> {
  await nameAgentRun(input);
}
