import { isSafeGitBranchName } from '@auto-swe/shared/lib/gitRef';
import { z } from 'zod';
import { isValidTicketId } from '../ticketId.js';

/**
 * What a tool result may carry, and nothing else.
 *
 * An MCP result goes into a model's context, so anything written by another person (a ticket
 * description, a step's error text, a trace) is a prompt-injection channel. Every projection here
 * is therefore an explicit allowlist, built in two layers: the schema that reads the REST body
 * names only the fields we use (so an added REST field cannot reach a tool by accident), and the
 * schema of the result is the shape clients are told about. Free text never appears: identifiers,
 * enums, numbers, timestamps, one validated URL, and the few short names team members author (a
 * template, a node, a human step's title), clipped and stripped of control characters.
 *
 * One deliberate exception, an explicit product decision: the run tools return a run's initiator
 * name and email and the initiating service principal's name. These are user- or admin-controlled
 * text. They are control/bidi-stripped and length-clipped but NOT semantically sanitized, so a
 * consumer must treat them as untrusted text.
 */

/**
 * What a model reads but a person reviewing the transcript does not see: format characters (zero
 * width, bidi overrides), private use, the tag block (U+E0000-E007F, "ASCII smuggling") and
 * unpaired surrogates are removed. Control characters and line separators become spaces.
 */
const INVISIBLE = /[\p{Cf}\p{Co}\p{Cs}\u{E0000}-\u{E007F}]/gu;
const SPACING_CONTROLS = /[\p{Cc}\u2028\u2029]/gu;

export const cleaned = (s: string) =>
  s.replace(INVISIBLE, '').replace(SPACING_CONTROLS, ' ').trim();

/**
 * Text someone or some model wrote, cleaned and cut to at most `max` code points (the last one an
 * ellipsis when it was cut). `truncated` says whether anything was lost, so a reader knows to open
 * the dashboard for the rest.
 */
export function clip(text: string, max: number): { text: string; truncated: boolean } {
  const points = [...cleaned(text)];
  return points.length > max
    ? { text: `${points.slice(0, max - 1).join('')}…`, truncated: true }
    : { text: points.join(''), truncated: false };
}

/** A short name authored by a team member: cleaned, at most `max` code points. */
export const shortName = (max: number) =>
  z.string().transform((s) => [...cleaned(s)].slice(0, max).join(''));

/** An enum-like status from the REST body; anything that is not one is reported as UNKNOWN. */
export const status = z.string().transform((s) => (/^[A-Z][A-Z_]{0,31}$/.test(s) ? s : 'UNKNOWN'));

/** A ticket id that satisfies the charset the submit route enforces; anything else is dropped. */
export const ticketId = z.string().transform((s) => (isValidTicketId(s) ? s : null));

export const timestamp = z.string().max(40);
export const nullableTimestamp = timestamp
  .nullable()
  .optional()
  .transform((v) => v ?? null);

/** A Prisma `Decimal` arrives as a string or a number; the tool reports a number. */
export const money = z
  .union([z.string(), z.number()])
  .transform((v) => Number(v))
  .pipe(z.number().finite());

export const count = z.coerce.number().int().min(0);

const inputType = z.enum(['string', 'number', 'boolean', 'array', 'connection']);
const schemaIdentifier = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => cleaned(s) === s);
const schemaEnum = z.array(z.union([schemaIdentifier, z.number().finite()])).max(50);
const inputField = z.object({
  description: z.string().optional(),
  enum: schemaEnum.optional(),
  format: z.literal('uuid').optional(),
  items: z
    .object({
      enum: schemaEnum.optional(),
      format: z.literal('uuid').optional(),
      type: z.enum(['string', 'number', 'boolean']),
    })
    .optional(),
  type: inputType,
});
const reducedInputSchema = z.object({
  properties: z.record(schemaIdentifier, inputField).refine((p) => Object.keys(p).length <= 100),
  required: z.array(schemaIdentifier).max(100).optional(),
  type: z.literal('object'),
});
export const templatesOutput = z.object({
  templates: z.array(
    z.object({
      description: z.string(),
      id: z.string().uuid(),
      inputSchema: reducedInputSchema.nullable(),
      name: z.string(),
    })
  ),
});
export const restTemplates = z.object({
  data: z.array(
    z.object({
      activeVersion: z.number().int().positive().nullable(),
      description: shortName(500),
      id: z.string().uuid(),
      inputSchema: z.unknown().transform((schema) => {
        const parsed = reducedInputSchema.safeParse(schema);
        if (!parsed.success) {
          return null;
        }
        return {
          ...parsed.data,
          properties: Object.fromEntries(
            Object.entries(parsed.data.properties).map(([key, field]) => [
              key,
              {
                ...field,
                ...(field.description !== undefined
                  ? { description: shortName(280).parse(field.description) }
                  : {}),
              },
            ])
          ),
        };
      }),
      name: shortName(200),
      status: z.string(),
    })
  ),
});
export const startTemplateRunOutput = z.object({
  status: z.enum(['started', 'already_submitted']),
  workRequestId: z.string().uuid(),
});

// ── What the REST routes return, reduced to the fields a tool uses ──

export const meta = z.object({ limit: z.number(), offset: z.number(), total: z.number() });

const workRequestRef = z
  .object({ externalTicketId: ticketId, id: z.string().uuid() })
  .nullable()
  .optional()
  .transform((v) => v ?? null);

export const restRepositories = z.object({
  data: z.array(
    z.object({
      defaultBranch: shortName(200),
      id: z.string().uuid(),
      isActive: z.boolean(),
      organizationName: shortName(200).nullable(),
      repoName: shortName(200).nullable(),
      team: z
        .object({ id: z.string().uuid(), name: shortName(200), slug: shortName(100) })
        .nullable(),
      type: z.string(),
    })
  ),
  meta,
});

export const restWorkRequests = z.object({
  data: z.array(
    z.object({
      activeWorkflows: z.array(z.object({ currentStatus: status, id: z.string().uuid() })),
      createdAt: timestamp,
      externalTicketId: ticketId,
      id: z.string().uuid(),
      requestedBy: z
        .object({ id: z.string() })
        .nullable()
        .optional()
        .transform((v) => v ?? null),
    })
  ),
  meta,
});

/** A trigger reference id longer than this is dropped, not truncated: a clipped id looks valid. */
export const TRIGGER_REF_ID_MAX = 200;

/**
 * Run provenance as the REST routes send it. Each name is team-member or user authored, so it is
 * cleaned and clipped like every other name here; a body without the field reads as null.
 */
const restProvenance = {
  initiatedBy: z
    .object({
      email: shortName(320),
      id: z.string().uuid(),
      name: shortName(200).nullable().optional().default(null),
    })
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  initiatedByService: z
    .object({ id: z.string().uuid(), name: shortName(200) })
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  rerunOfRunId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  trigger: z
    .string()
    .nullable()
    .optional()
    .transform((v) => (v != null && /^[a-z][a-z-]{0,31}$/.test(v) ? v : null)),
  triggerRefId: z
    .string()
    .transform((s) => {
      const c = cleaned(s);
      return [...c].length > TRIGGER_REF_ID_MAX ? null : c;
    })
    .nullable()
    .optional()
    .transform((v) => v ?? null),
};

const outputProvenance = {
  initiatedBy: z
    .object({ email: z.string(), id: z.string(), name: z.string().nullable() })
    .nullable(),
  initiatedByService: z.object({ id: z.string(), name: z.string() }).nullable(),
  rerunOfRunId: z.string().nullable(),
  trigger: z.string().nullable(),
  triggerRefId: z.string().nullable(),
};

export const restRuns = z.object({
  data: z.array(
    z.object({
      costUsdAccrued: money,
      endedAt: nullableTimestamp,
      id: z.string().uuid(),
      /** Read by `cancel_run` to cancel only runs the caller launched; never returned by a tool. */
      isMine: z.boolean().optional(),
      ...restProvenance,
      startedAt: timestamp,
      status,
      templateName: shortName(200).nullable(),
      workRequest: workRequestRef,
    })
  ),
  meta,
});

export const restRun = z.object({
  data: z.object({
    costUsdAccrued: money,
    endedAt: nullableTimestamp,
    id: z.string().uuid(),
    ...restProvenance,
    result: z.unknown().optional(),
    startedAt: timestamp,
    status,
    steps: z.array(
      z.object({
        attempt: count,
        error: z.string().nullable().optional(),
        nodeId: shortName(100),
        status,
      })
    ),
    templateName: shortName(200),
    tokensInputTotal: count,
    tokensOutputTotal: count,
    workRequest: workRequestRef,
  }),
});

export const restHumanSteps = z.object({
  data: z.array(
    z.object({
      currentApprovers: count,
      id: z.string().uuid(),
      kind: shortName(50),
      nodeId: shortName(100),
      requestedAt: timestamp,
      requiredApprovers: count,
      runId: z.string().uuid(),
      timeoutAt: nullableTimestamp,
      title: shortName(200),
    })
  ),
});

// ── What a tool returns ──

const page = { limit: z.number().int(), offset: z.number().int(), total: z.number().int() };
const ticketRef = z.object({ externalTicketId: z.string().nullable(), id: z.string() }).nullable();

export const repositoriesOutput = z.object({
  repositories: z.array(
    z.object({
      defaultBranch: z.string(),
      id: z.string(),
      isActive: z.boolean(),
      organizationName: z.string().nullable(),
      repoName: z.string().nullable(),
      team: z.object({ id: z.string(), name: z.string(), slug: z.string() }).nullable(),
    })
  ),
  ...page,
});

export const workRequestsOutput = z.object({
  workRequests: z.array(
    z.object({
      activeWorkflows: z.array(z.object({ id: z.string(), status: z.string() })),
      createdAt: z.string(),
      externalTicketId: z.string().nullable(),
      id: z.string(),
      isMine: z.boolean(),
    })
  ),
  ...page,
});

export const runsOutput = z.object({
  runs: z.array(
    z.object({
      costUsdAccrued: z.number(),
      endedAt: z.string().nullable(),
      id: z.string(),
      ...outputProvenance,
      startedAt: z.string(),
      status: z.string(),
      templateName: z.string().nullable(),
      workRequest: ticketRef,
    })
  ),
  ...page,
});

export const runOutput = z.object({
  branch: z.string().nullable(),
  costUsdAccrued: z.number(),
  dashboardUrl: z.string(),
  diffStat: z
    .object({
      deletions: z.number().int(),
      filesChanged: z.number().int(),
      insertions: z.number().int(),
    })
    .nullable(),
  endedAt: z.string().nullable(),
  failure: z
    .object({
      type: z.enum([
        'AGENT_NOT_LAUNCHABLE',
        'AGENT_RUN_CONCURRENCY_EXCEEDED',
        'AGENT_RUN_DIFF_TOO_LARGE',
        'AGENT_RUN_EXPORT_TOO_LARGE',
        'AGENT_RUN_PATH_OUT_OF_SCOPE',
        'AGENT_RUN_PUSH_POLICY',
        'AGENT_RUNS_DISABLED',
        'BUDGET_EXCEEDED',
        'DRAFT_PR_UNSUPPORTED',
        'MODEL_PRICE_UNAVAILABLE',
        'MODEL_UNPRICED',
        'PR_CREATE_FAILED',
        'SECURITY_GATE_FAILURE',
        'SECURITY_GATE_UNAVAILABLE',
        'TIMED_OUT',
        'UNKNOWN',
      ]),
    })
    .nullable(),
  id: z.string(),
  ...outputProvenance,
  result: z.object({ prNumber: z.number().int(), prUrl: z.string() }).nullable(),
  startedAt: z.string(),
  status: z.string(),
  steps: z.array(
    z.object({
      attempt: z.number().int(),
      failed: z.boolean(),
      nodeId: z.string(),
      status: z.string(),
    })
  ),
  templateName: z.string(),
  tokensInputTotal: z.number().int(),
  tokensOutputTotal: z.number().int(),
  workRequest: ticketRef,
});

/** An agent version's adversary pairing: the paired agent's key and its default review rounds. */
const pairing = z.object({ key: z.string(), rounds: z.number().int().min(1).max(5) }).nullable();
const restPairing = z
  .object({ key: shortName(130), rounds: z.number().int().min(1).max(5) })
  .nullable();

export const agentsOutput = z.object({
  agents: z.array(
    z.object({
      adversary: pairing.describe(
        'The adversary paired with this agent (key, default rounds), or null when it has none.'
      ),
      description: z.string().nullable(),
      key: z.string(),
      name: z.string(),
      version: z.number().int(),
    })
  ),
});
export const restAgents = z.object({
  data: z.array(
    z.object({
      adversary: restPairing.optional().default(null),
      description: shortName(300).nullable(),
      key: shortName(130),
      name: shortName(200),
      version: z.number().int().positive(),
    })
  ),
});
export const waitOutput = z
  .object({
    ...runOutput.shape,
    changed: z.boolean(),
    pendingHumanStep: z
      .object({ id: z.string().uuid(), inboxUrl: z.string(), title: z.string() })
      .nullable(),
  })
  .partial()
  .required({ changed: true, pendingHumanStep: true });

export function projectRunOutcome(data: z.infer<typeof restRun>['data']) {
  const result = z
    .object({
      branch: z.string().optional(),
      filesChanged: z.array(z.object({ linesAdded: count, linesRemoved: count })).optional(),
    })
    .safeParse(data.result);
  const rawBranch = result.success ? result.data.branch : undefined;
  const branch =
    rawBranch && isSafeGitBranchName(rawBranch) && cleaned(rawBranch) === rawBranch
      ? rawBranch
      : null;
  const latestAttempts = new Map<string, (typeof data.steps)[number]>();
  for (const step of data.steps) {
    if (step.attempt >= (latestAttempts.get(step.nodeId)?.attempt ?? -1)) {
      latestAttempts.set(step.nodeId, step);
    }
  }
  let failed: (typeof data.steps)[number] | undefined;
  for (const step of data.steps) {
    if (step.status === 'FAILED' && latestAttempts.get(step.nodeId) === step) {
      failed = step;
    }
  }
  const type = failed?.error?.match(/^([A-Z][A-Z0-9_]*): /)?.[1];
  const failureSchema = runOutput.shape.failure.unwrap();
  const failure =
    data.status === 'FAILED' || data.status === 'TIMED_OUT'
      ? {
          type: failureSchema.shape.type.safeParse(type ?? data.status).success
            ? (type ?? data.status)
            : 'UNKNOWN',
        }
      : null;
  const files = result.success ? result.data.filesChanged : undefined;
  return {
    branch,
    diffStat: files
      ? {
          deletions: files.reduce((n, f) => n + f.linesRemoved, 0),
          filesChanged: files.length,
          insertions: files.reduce((n, f) => n + f.linesAdded, 0),
        }
      : null,
    failure,
  };
}

export const humanStepsOutput = z.object({
  humanSteps: z.array(
    z.object({
      currentApprovers: z.number().int(),
      id: z.string(),
      inboxUrl: z.string(),
      kind: z.string(),
      nodeId: z.string(),
      requestedAt: z.string(),
      requiredApprovers: z.number().int(),
      runId: z.string(),
      timeoutAt: z.string().nullable(),
      title: z.string(),
    })
  ),
  /** True when the route's cap was reached, so more may be waiting. */
  truncated: z.boolean(),
});

const MAX_PR_URL_LENGTH = 500;
const PR_PATH =
  /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,9})$/;

/**
 * A run's outcome, reduced to exactly `{ prUrl, prNumber }` or null.
 *
 * `result` is whatever the workflow's terminate node mapped, so it is an arbitrary object, and a
 * URL in it is attacker-influenced text. Only a pull request link on a GitHub host this platform
 * is configured for passes: `https://<host>/<owner>/<repo>/pull/<prNumber>`, no credentials, query
 * or fragment, and the number in the path is `prNumber`. The URL returned is rebuilt from those
 * validated parts, never the input echoed.
 */
export function projectRunResult(
  result: unknown,
  githubHosts: readonly string[]
): { prNumber: number; prUrl: string } | null {
  if (typeof result !== 'object' || result === null) {
    return null;
  }
  const { prUrl, prNumber } = result as Record<string, unknown>;
  if (
    typeof prUrl !== 'string' ||
    prUrl.length > MAX_PR_URL_LENGTH ||
    !Number.isSafeInteger(prNumber) ||
    (prNumber as number) < 1
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return null;
  }
  const host = url.host.toLowerCase();
  const path = PR_PATH.exec(url.pathname);
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    !githubHosts.includes(host) ||
    !path ||
    Number(path[3]) !== prNumber
  ) {
    return null;
  }
  return {
    prNumber: prNumber as number,
    prUrl: `https://${host}/${path[1]}/${path[2]}/pull/${path[3]}`,
  };
}

export type RepositoriesOutput = z.infer<typeof repositoriesOutput>;
export type WorkRequestsOutput = z.infer<typeof workRequestsOutput>;
export type RunsOutput = z.infer<typeof runsOutput>;
export type RunOutput = z.infer<typeof runOutput>;
export type HumanStepsOutput = z.infer<typeof humanStepsOutput>;

// ── Write tools ──

/** `POST /work-requests`: 201 on a start, 200 with `deduplicated` on a replay of the same key. */
export const restSubmitted = z.object({
  data: z.object({
    deduplicated: z.boolean().optional(),
    workflowIds: z.array(z.string().uuid().nullable()),
    workRequestId: z.string().uuid(),
  }),
});

export const submitOutput = z.object({
  status: z
    .enum(['started', 'already_submitted', 'already_running'])
    .describe(
      'started: a run was launched. already_submitted: this idempotency key had already launched a run, which is returned. already_running: this ticket already has a run in flight, and nothing was launched.'
    ),
  workRequestId: z
    .string()
    .uuid()
    .optional()
    .describe(
      'Identifies the submission. Pass it to cancel_run to stop its run, or to list_runs (workRequestId) to find the run id, which appears a moment after the submit.'
    ),
});

export const agentRunLimits = z.object({
  adversary: z
    .object({
      key: z.string().min(1).max(130),
      model: z.string().max(200).optional(),
      rounds: z.number().int().min(1).max(5),
    })
    .nullable()
    .optional()
    .default(null)
    .describe('The adversary the run uses: its agent key, optional model, and review rounds.'),
  deliver: z.enum(['none', 'draft_pr', 'branch']),
  maxSteps: z.number().int().positive(),
  maxWallClockSeconds: z.number().int().positive(),
  model: z.string().max(200).optional().describe('The worker model the run uses, when overridden.'),
});

export const startAgentRunOutput = z.object({
  effective: agentRunLimits.nullable(),
  status: z.enum(['started', 'already_submitted']),
  workRequestId: z.string().uuid(),
});

/** `POST /workflow-runs/:id/cancel`. */
export const restCancelled = z.object({
  data: z.object({ id: z.string().uuid(), status: z.literal('CANCELLED') }),
});

export const cancelOutput = z.object({
  notCancelled: z
    .array(z.object({ reason: z.string(), runId: z.string().uuid() }))
    .describe('Runs found for the work request that were not cancelled, each with the reason.'),
  runIds: z.array(z.string().uuid()).describe('The runs that were cancelled.'),
  status: z
    .enum(['CANCELLED', 'PARTIAL'])
    .describe(
      'CANCELLED: every run asked about was cancelled. PARTIAL: some were not; see notCancelled.'
    ),
});
