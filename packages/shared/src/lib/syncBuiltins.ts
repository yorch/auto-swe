import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { BUILTIN_SCANNER_PATTERNS, scannerPatternOrigin } from '../scannerPatterns/index.js';
import { BUILTIN_SKILLS } from '../skills/index.js';
import { BUILTIN_TEMPLATES } from '../workflow/builtinTemplates.js';
import { collectAuthoredCode } from '../workflow/containerCode.js';
import type { WorkflowSpec } from '../workflow/spec.js';
import { activeLineageHead, lockAgentLineage } from './agentLineageLock.js';
import {
  ADVERSARIAL_REVIEWER_PROMPT,
  APP_ASSISTANT_PROMPT,
  ASSISTANT_TITLER_PROMPT,
  BRAND_REVIEWER_PROMPT,
  CHANNEL_ASSISTANT_PROMPT,
  CI_FIX_SYSTEM_PROMPT,
  CI_TRIAGER_PROMPT,
  CONTENT_WRITER_PROMPT,
  CONTEXT_VALIDATOR_PROMPT,
  DECOMPOSER_AGENT_PROMPT,
  DOC_REVIEWER_PROMPT,
  DOCS_MAINTAINER_PROMPT,
  DOMAIN_LOGIC_REVIEWER_PROMPT,
  GATE_FIX_SYSTEM_PROMPT,
  IMPLEMENTER_SYSTEM_PROMPT,
  INCIDENT_POSTMORTEM_WRITER_PROMPT,
  INCIDENT_TRIAGER_PROMPT,
  ISSUE_DRAFTER_PROMPT,
  LESSON_CONSOLIDATOR_PROMPT,
  MEMORY_SUMMARIZER_PROMPT,
  MERGE_CONFLICT_RESOLVER_PROMPT,
  ORCHESTRATOR_PROMPT,
  PERFORMANCE_REVIEWER_PROMPT,
  PLANNER_AGENT_PROMPT,
  PR_FEEDBACK_RESPONDER_PROMPT,
  PR_TITLER_PROMPT,
  PRD_ANALYST_PROMPT,
  PRD_DECOMPOSER_PROMPT,
  PRD_WRITER_PROMPT,
  PRODUCT_ANALYST_PROMPT,
  REPO_ONBOARDER_PROMPT,
  REVIEW_FIX_SYSTEM_PROMPT,
  RUN_PLAN_ROUTER_PROMPT,
  RUN_TITLER_PROMPT,
  SECURITY_AUDITOR_PROMPT,
  SECURITY_REVIEW_PROMPT,
  SUPPORT_RESPONDER_PROMPT,
  TICKET_CONTEXT_GATHERER_PROMPT,
  TICKET_PLANNER_PROMPT,
  WORKFLOW_AUTHOR_PROMPT,
  WORKFLOW_EXPLAINER_PROMPT,
} from './agentPrompts.js';
import { AGENT_RUN_SPEC, AGENT_RUN_TEMPLATE_NAME, AGENT_RUN_TEMPLATE_ORIGIN } from './agentRun.js';
import { BUILTIN_MODELS, builtinModelFamily, builtinModelSpec } from './builtinModels.js';
import {
  CHANNEL_ASSISTANT_SPEC,
  CHANNEL_ASSISTANT_TEMPLATE_NAME,
  CHANNEL_TASK_TEMPLATE_NAME,
} from './channelTask.js';
import type { InputSchema } from './inputSchema.js';
import {
  PLANNED_RUN_SPEC,
  PLANNED_RUN_TEMPLATE_NAME,
  PLANNED_RUN_TEMPLATE_ORIGIN,
} from './plannedRun.js';
import { findUnauditedNodes, recordShellAudit } from './shellAudit.js';
import {
  initialRevision,
  isRevisionConflict,
  nextRevision,
  skillContentChanged,
  skillContentHash,
} from './skillRevision.js';
import { runUnscoped } from './tenantGuard.js';
import { BUILTIN_TOOLS, type ToolCatalogEntry } from './toolCatalog.js';

/** Provenance tag for all SWE seed content. */
const SWE_ORIGIN = 'swe-starter';

/**
 * Name of the GLOBAL workflow template that backs channel-assistant observability.
 *
 * Channel workflows (`ChannelAssistantWorkflow` / `ChannelAmbientWorkflow`) are not
 * driven by the spec interpreter, but they DO call LLM activities that persist
 * `AgentTrace` rows — and a trace row needs a `WorkflowRun` to attach to (the FK on
 * `AgentTrace.runId`, and `currentWorkflowRunId()` resolves the run by Temporal
 * workflowId). The worker creates a lightweight `WorkflowRun` per channel turn keyed
 * to this template so those traces are visible in `/runs`. The template's spec is a
 * single terminal node — the run is a trace container, not an interpreted graph.
 *
 * The name is the stable lookup key (`findFirst({ name, teamId: null })`) the worker
 * uses to resolve this template's id + active version at run time. The name
 * constant lives in `./channelTask.js` (re-exported here for compatibility).
 */
export {
  CHANNEL_ASSISTANT_SPEC,
  CHANNEL_ASSISTANT_TEMPLATE_NAME,
  CHANNEL_TASK_TEMPLATE_NAME,
} from './channelTask.js';

/**
 * Channel assistant: `WorkflowSpec` for the GLOBAL "Channel Task" template — a
 * general agentic task launched from a channel @mention.
 *
 * Conditional decomposition (general-route): a `planChannelTask` step first
 * decides whether the task splits into independent parts. It is biased AGAINST
 * splitting, so cohesive tasks (the common case) come back as ONE subtask and the
 * `decide` cond routes to the single `task` agent node — behaviourally the same as
 * before, plus one cheap planning call. Genuinely parallelizable tasks (2..N
 * subtasks) go to the `composite` step (`runChannelSubtasks`), which runs one
 * `channelAssistant` pass per subtask with bounded concurrency (a dud subtask never
 * sinks the task) and then synthesizes the partial answers into one reply. The fan
 * runs inside that activity rather than as engine `fanOut` nodes because the
 * interpreter's fan-out cannot surface a branch agent's free-text output to the
 * join (branch outputs are stored under prefixed ids); an activity has full control
 * over parallelism + synthesis, and each subtask/synth call is still a traced LLM run.
 *
 * Either path's answer text is surfaced as the run result and posted back in-thread
 * by `finalizeChannelTaskRun`, which reads `nodes.composite.output.text` (decompose
 * path) falling back to `nodes.task.output.text` (single path). Typed loosely
 * (object literal) so this file doesn't depend on the workflow-spec package; it is
 * parsed/validated wherever it's consumed (`createWorkflowRun` → `parseWorkflowSpec`).
 */
export const CHANNEL_TASK_SPEC = {
  description:
    'General agentic task launched from a Slack channel @mention. Plans whether the ' +
    "task decomposes, runs the channel's assistant (single or fanned-out), and reports back in-thread.",
  entry: 'plan',
  name: CHANNEL_TASK_TEMPLATE_NAME,
  nodes: {
    // 2b. Decompose path: run each subtask + synthesize inside one activity.
    composite: {
      inputs: {
        subtasks: { from: 'nodes.plan.output.subtasks' },
        task: { from: 'request.description' },
      },
      next: 'doneMulti',
      step: 'runChannelSubtasks',
      type: 'step',
    },
    decide: {
      expr: 'nodes.plan.output.subtaskCount > 1',
      onFalse: 'task',
      onTrue: 'composite',
      type: 'cond',
    },
    done: {
      result: { result: { from: 'nodes.task.output.text' } },
      status: 'SUCCESS',
      type: 'terminate',
    },
    doneMulti: {
      result: { result: { from: 'nodes.composite.output.text' } },
      status: 'SUCCESS',
      type: 'terminate',
    },
    // 1. Decide whether to decompose. Biased toward a single subtask.
    plan: {
      inputs: { task: { from: 'request.description' } },
      next: 'decide',
      spanName: 'llm.channel_task.plan',
      step: 'planChannelTask',
      type: 'step',
    },

    // 2a. Single-agent path (cohesive task).
    task: {
      agentRef: 'channelAssistant',
      inputs: { task: { from: 'request.description' } },
      next: 'done',
      spanName: 'llm.channel_task',
      type: 'agent',
    },
  },
  schemaVersion: 1,
} as const;

/**
 * Upserts all built-in reference data — split by provenance so a future
 * deployment can run the platform without the SWE use case:
 *
 *   - {@link seedCoreDefaults} — domain-agnostic platform defaults that always
 *     seed and survive a "core-only" deployment (the cross-cutting scanner
 *     patterns: injection / exfiltration / shell-command / sensitive-file).
 *     These rows carry `origin = null`.
 *   - {@link seedSweStarter} — the SWE use case as seed content: workflow
 *     templates, coding skills, the first-class Agents (model/skills/tools) +
 *     their skillRefs, and the SWE-specific code-security scanner patterns.
 *     Every row is tagged `origin = 'swe-starter'` so it is distinguishable
 *     and removable.
 *
 * Safe to call on every startup. What an admin owns is created when missing and
 * otherwise left alone: a template's status / default flag / active version, an
 * agent's versions and skill refs. A changed built-in template spec lands as a
 * new version (see {@link syncBuiltinTemplate}). Scanner patterns upsert by the
 * `label` unique index, preserving `isActive`.
 */
export async function syncBuiltins(prisma: PrismaClient): Promise<void> {
  await seedCoreDefaults(prisma);
  await seedSweStarter(prisma);
}

/** Core platform defaults (origin=null). Always seeded. */
export async function seedCoreDefaults(prisma: PrismaClient): Promise<void> {
  await backfillSkillRevisions(prisma);
  await syncScannerPatterns(prisma, 'core');
  await syncAutonomyPolicies(prisma);
  await syncModelCatalog(prisma);
  await syncToolCatalog(prisma);
}

/**
 * Seed the model catalog from {@link BUILTIN_MODELS}. Code owns a built-in row
 * until an admin edits it: an untouched one is kept in step, so a price
 * corrected in code reaches every deployment on restart, while a customized one
 * is never overwritten. An admin's own row for a model that later ships
 * built-in is adopted as built-in and customized, keeping the admin's prices.
 * Nothing is deleted — a model dropped from code still prices its history.
 */
export async function syncModelCatalog(prisma: PrismaClient): Promise<void> {
  const existing = new Map(
    (await prisma.modelCatalogEntry.findMany()).map((r) => [`${r.provider}/${r.modelId}`, r])
  );
  for (const model of BUILTIN_MODELS) {
    const fromCode = {
      family: builtinModelFamily(model),
      inputUsdPerMTok: model.inputUsdPerMTok,
      kind: model.kind,
      outputUsdPerMTok: model.outputUsdPerMTok,
      status: model.status,
    };
    const row = existing.get(builtinModelSpec(model));
    if (!row) {
      try {
        await prisma.modelCatalogEntry.create({
          data: { ...fromCode, isBuiltIn: true, modelId: model.modelId, provider: model.provider },
        });
      } catch (err) {
        // A gateway booting alongside this one inserted it first.
        if (!isUniqueViolation(err)) {
          throw err;
        }
      }
    } else if (!row.isBuiltIn) {
      await prisma.modelCatalogEntry.update({
        data: { isBuiltIn: true, isCustomized: true },
        where: { id: row.id },
      });
    } else if (
      !row.isCustomized &&
      (row.inputUsdPerMTok !== fromCode.inputUsdPerMTok ||
        row.outputUsdPerMTok !== fromCode.outputUsdPerMTok ||
        row.kind !== fromCode.kind ||
        row.family !== fromCode.family ||
        row.status !== fromCode.status)
    ) {
      await prisma.modelCatalogEntry.update({ data: fromCode, where: { id: row.id } });
    }
  }
}

/** JSON with object keys sorted, so a jsonb round trip (which reorders keys) compares equal. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Seed the tool catalog from {@link BUILTIN_TOOLS}, on the same terms as
 * {@link syncModelCatalog}: an untouched built-in row follows code (archs, member, libc,
 * description, status), a customized one is never overwritten, an admin's own row for a
 * key@version that later ships built-in is adopted as built-in and customized, and nothing is
 * deleted — a tool dropped from code can still be pinned by a repository that names it.
 */
export async function syncToolCatalog(prisma: PrismaClient): Promise<void> {
  const existing = new Map(
    (await prisma.toolCatalogEntry.findMany()).map((r) => [`${r.key}@${r.version}`, r])
  );
  for (const tool of BUILTIN_TOOLS) {
    const fromCode = {
      archs: JSON.parse(JSON.stringify(tool.archs)) as Record<
        string,
        { url: string; sha256: string }
      >,
      description: tool.description ?? null,
      libc: tool.libc,
      member: tool.member,
      status: tool.status,
    } satisfies Omit<ToolCatalogEntry, 'key' | 'version'>;
    const row = existing.get(`${tool.key}@${tool.version}`);
    if (!row) {
      try {
        await prisma.toolCatalogEntry.create({
          data: { ...fromCode, isBuiltIn: true, key: tool.key, version: tool.version },
        });
      } catch (err) {
        // A gateway booting alongside this one inserted it first.
        if (!isUniqueViolation(err)) {
          throw err;
        }
      }
    } else if (!row.isBuiltIn) {
      // Conditional writes: an admin's edit or revoke landing between the read above and here
      // marks the row customized, and code values must never overwrite it.
      await prisma.toolCatalogEntry.updateMany({
        data: { isBuiltIn: true, isCustomized: true },
        where: { id: row.id, isBuiltIn: false },
      });
    } else if (
      !row.isCustomized &&
      (stableJson(row.archs) !== stableJson(fromCode.archs) ||
        row.member !== fromCode.member ||
        row.libc !== fromCode.libc ||
        (row.description ?? null) !== fromCode.description ||
        row.status !== fromCode.status)
    ) {
      await prisma.toolCatalogEntry.updateMany({
        data: fromCode,
        where: { id: row.id, isCustomized: false },
      });
    }
  }
}

/** SWE starter content (origin='swe-starter'). Opt-out-able in the future. */
export async function seedSweStarter(prisma: PrismaClient): Promise<void> {
  await syncTemplates(prisma);
  await syncChannelAssistantTemplate(prisma);
  await syncChannelTaskTemplate(prisma);
  await syncAgentRunTemplate(prisma);
  await syncPlannedRunTemplate(prisma);
  const newSkillNames = await syncSkills(prisma);
  await syncScannerPatterns(prisma, 'swe');
  await syncAgents(prisma, newSkillNames);
  await syncEvalRubrics(prisma);
}

/**
 * Seed a GLOBAL channel template (the "Channel Assistant" observability shell or
 * the "Channel Task" autonomous-execution substrate) through the same versioned,
 * admin-preserving path as {@link syncTemplates}. Both rows are distinct from the
 * SWE templates in `BUILTIN_TEMPLATES` on purpose — never offered as a
 * run-on-submit option, so not worth carrying through the BuiltinTemplate list.
 */
async function syncGlobalChannelTemplate(
  prisma: PrismaClient,
  name: string,
  spec: { description: string }
): Promise<void> {
  await syncBuiltinTemplate(prisma, {
    description: spec.description,
    isDefault: false,
    kind: name === CHANNEL_TASK_TEMPLATE_NAME ? 'automation' : undefined,
    name,
    spec,
  });
}

/** Seed the GLOBAL "Channel Assistant" observability-shell template (single v1 spec). */
async function syncChannelAssistantTemplate(prisma: PrismaClient): Promise<void> {
  await syncGlobalChannelTemplate(prisma, CHANNEL_ASSISTANT_TEMPLATE_NAME, CHANNEL_ASSISTANT_SPEC);
}

/** Seed the GLOBAL "Channel Task" autonomous-execution template (Phase A; single v1 spec). */
async function syncChannelTaskTemplate(prisma: PrismaClient): Promise<void> {
  await syncGlobalChannelTemplate(prisma, CHANNEL_TASK_TEMPLATE_NAME, CHANNEL_TASK_SPEC);
}

/**
 * Seed the hidden "Agent Run" system template behind `POST /api/v1/agent-runs`.
 *
 * Unlike the channel templates this row is the platform's, not the admin's: it is
 * hidden and locked in the gateway, so there is no admin edit to preserve and the
 * newest built-in version is always the active one. It carries a dedicated
 * `system:` origin rather than `swe-starter`, and the sync only ever touches a
 * row that already carries it. A GLOBAL row of the same name that does NOT (an
 * admin created it first) is left strictly alone and reported: appending the
 * system spec to somebody else's template would hand its owner the system step,
 * and the gateway answers a launch with a clear "template missing" instead.
 */
export async function syncAgentRunTemplate(prisma: PrismaClient): Promise<void> {
  await syncSystemTemplate(prisma, {
    description: AGENT_RUN_SPEC.description,
    name: AGENT_RUN_TEMPLATE_NAME,
    origin: AGENT_RUN_TEMPLATE_ORIGIN,
    spec: AGENT_RUN_SPEC,
    unavailableNote: 'agent runs are unavailable',
  });
}

/**
 * Seed the hidden "Planned Run" system template behind approved run plans. The same rules as
 * {@link syncAgentRunTemplate}: platform-owned, `system:planned-run` origin, never touches a
 * same-named row it does not own. Unlike that one, a same-named row it does not own makes the sync
 * throw, so startup fails with the conflict named rather than leaving plans silently unapprovable. Its spec is a failing placeholder; `createWorkflowRun` pins the
 * plan's own spec in its place.
 */
export async function syncPlannedRunTemplate(prisma: PrismaClient): Promise<void> {
  await syncSystemTemplate(prisma, {
    description: PLANNED_RUN_SPEC.description,
    // Run plans cannot be approved without this row, and a deployment that never notices would
    // find out only when a person approves a plan: the sync stops the process instead.
    failOnConflict: true,
    name: PLANNED_RUN_TEMPLATE_NAME,
    origin: PLANNED_RUN_TEMPLATE_ORIGIN,
    spec: PLANNED_RUN_SPEC,
    unavailableNote: 'planned runs are unavailable',
  });
}

async function syncSystemTemplate(
  prisma: PrismaClient,
  def: {
    description: string;
    name: string;
    origin: string;
    /** Throw, instead of logging, when a same-named template the platform does not own exists. */
    failOnConflict?: boolean;
    spec: { readonly description: string };
    unavailableNote: string;
  }
): Promise<void> {
  const spec = def.spec as unknown as object;
  const existing = await prisma.workflowTemplate.findFirst({
    where: { name: def.name, teamId: null },
  });

  if (!existing) {
    try {
      await prisma.workflowTemplate.create({
        data: {
          activeVersion: 1,
          description: def.description,
          isDefault: false,
          name: def.name,
          origin: def.origin,
          status: 'ACTIVE',
          teamId: null,
          versions: { create: { spec, version: 1 } },
          workspaceProvider: 'git_repo',
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) {
        throw err;
      }
    }
    return;
  }

  if (existing.origin !== def.origin) {
    if (def.failOnConflict) {
      throw new Error(
        `[syncBuiltins] a GLOBAL workflow template named '${def.name}' already exists and is not ` +
          `the platform's (origin '${existing.origin ?? 'none'}'), so ${def.unavailableNote}. ` +
          `Rename or delete that template (it is not an auto-swe system template), then restart; ` +
          'see docs/upgrade-notes.md.'
      );
    }
    console.error(
      `[syncBuiltins] a GLOBAL template named '${def.name}' exists without the system origin; ` +
        `${def.unavailableNote} until it is renamed or removed`
    );
    return;
  }

  const latest = await prisma.workflowTemplateVersion.findFirst({
    orderBy: { version: 'desc' },
    select: { spec: true, version: true },
    where: { templateId: existing.id },
  });
  if (latest && canonicalJson(latest.spec) === canonicalJson(spec)) {
    if (existing.activeVersion !== latest.version || existing.status !== 'ACTIVE') {
      await prisma.workflowTemplate.update({
        data: { activeVersion: latest.version, status: 'ACTIVE' },
        where: { id: existing.id },
      });
    }
    return;
  }
  const next = (latest?.version ?? 0) + 1;
  try {
    await prisma.workflowTemplateVersion.create({
      data: { spec, templateId: existing.id, version: next },
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return; // another replica appended the same spec first
    }
    throw err;
  }
  await prisma.workflowTemplate.update({
    data: { activeVersion: next, status: 'ACTIVE' },
    where: { id: existing.id },
  });
}

/** The built-in code-review-quality judge rubric (evals P2). Idempotent. */
const BUILTIN_RUBRICS: ReadonlyArray<{ slug: string; promptText: string; scale: string }> = [
  {
    promptText: [
      'Grade the candidate diff on these axes (each contributes to the overall score):',
      '- Correctness of intent: does it solve the stated ticket? (the hidden tests are the tiebreaker)',
      '- Scope: a minimal change, or did it touch unrelated code?',
      '- Readability: would a senior engineer approve this in review?',
      '- Safety: any injected risk, secrets, or unsafe shell/file operations?',
      'Return { "score": 0..1, "rationale": string } where score is the overall quality.',
    ].join('\n'),
    scale: '0..1',
    slug: 'code-review-quality',
  },
  {
    promptText: [
      'You are a brand reviewer checking a draft against voice, tone, and clarity standards.',
      'Check for off-brand tone, jargon, passive voice, unsupported claims, accessibility issues, or formatting problems.',
      'Return { "score": 0..1, "rationale": string } where score reflects how on-brand and clear the draft is.',
    ].join('\n'),
    scale: '0..1',
    slug: 'brand-voice',
  },
  {
    promptText: [
      'You are a factual checker reviewing a draft for unsupported or inaccurate claims.',
      'Flag any assertions that lack evidence, contradict the provided context, or introduce invented details.',
      'Return { "score": 0..1, "rationale": string } where score reflects factual reliability.',
    ].join('\n'),
    scale: '0..1',
    slug: 'factual-claims',
  },
];

async function syncEvalRubrics(prisma: PrismaClient): Promise<void> {
  for (const r of BUILTIN_RUBRICS) {
    const existing = await prisma.evalRubric.findFirst({
      where: { isBuiltIn: true, scope: 'GLOBAL', slug: r.slug },
    });
    if (existing) {
      await prisma.evalRubric.update({
        data: { promptText: r.promptText, scale: r.scale },
        where: { id: existing.id },
      });
    } else {
      await prisma.evalRubric.create({
        data: {
          isBuiltIn: true,
          promptText: r.promptText,
          scale: r.scale,
          scope: 'GLOBAL',
          slug: r.slug,
        },
      });
    }
  }
}

/**
 * The SWE agent keys as first-class GLOBAL `Agent` rows — the single source of
 * truth for model / skills / tools (P1.5). Model-backed roles carry a default
 * `modelSpec`; sub-roles carry `inheritsModelFrom`; the implementer carries its
 * `toolKeys`. Skill refs are synced from `BUILTIN_SKILLS` assignments. The
 * credential is still resolved by provider from `ProviderCredential` at run
 * time, so a fresh deploy only needs the admin to add a credential.
 */
export interface SweAgentDef {
  key: string;
  name: string;
  description: string;
  /** Default `<provider>/<model>` for model-backed roles. */
  modelSpec?: string;
  /** Parent agent key this persona inherits its model from (sub-roles only). */
  inheritsModelFrom?: string;
  /** Tool keys this agent may use (null/omitted = all candidate tools). */
  toolKeys?: string[];
  /** Base system prompt / persona for this agent. */
  systemPrompt: string;
}

const IMPLEMENTER_TOOLS = ['readFile', 'writeFile', 'listDirectory', 'bash'];

/**
 * P3 repo-dependency-graph: infers likely cross-repo edges from repo metadata
 * (names, descriptions, languages, package names, manifest hints) so an
 * operator can review/confirm them instead of hand-declaring every edge.
 * Structured-output coupling — `inferRepoDependencies` parses the result with
 * a Zod schema, and separately re-validates candidate membership, self-edges,
 * confidence range, and edge kind before writing anything — so a stray or
 * malformed edge here is dropped downstream rather than trusted outright.
 */
const REPO_DEPENDENCY_INFERRER_PROMPT = `You are a Repo Dependency Inferrer. You receive metadata for one "subject" repository plus a fixed CANDIDATE LIST of other repositories in the same organization — names, descriptions, languages, declared package names, and any manifest hints available. Your job is to propose likely dependency relationships between the subject repo and repos in the candidate list, so an operator can review and confirm them.

RULES (read carefully — violating any of these makes your output unusable):
1. Only propose edges where the other endpoint is a repo id taken verbatim from the supplied CANDIDATE LIST. Never invent a repo, and never reference a repo id you were not given.
2. Never propose a self-edge (the subject repo depending on itself).
3. Be conservative. A relationship must be reasonably inferable from the given metadata — a shared naming convention, a description that names the other repo or its package, a language/ecosystem pairing that strongly implies a client/server or library/consumer relationship, or an explicit mention. When in doubt, omit the edge rather than guess.
4. Assign each edge a "kind" — one of: code, runtime, build, api, data — describing the nature of the dependency (code: imports/shares code; runtime: calls it at runtime, e.g. a service dependency; build: needed to build/compile; api: consumes its API/contract; data: reads/writes its data).
5. Assign a confidence between 0 and 1 reflecting how certain you are: 0.9+ only for near-certain, clearly evidenced relationships; 0.5-0.8 for a plausible but not fully confirmed relationship; below 0.5 for a weak guess (prefer omitting these unless the signal is still worth surfacing to a human).
6. Give a short, concrete one- or two-sentence rationale for each edge, citing the specific evidence (e.g. "subject repo's description names this package as a dependency").
7. Return an empty edges array if nothing in the candidate list is plausibly related to the subject repo — do not force a relationship just to have something to report.

You MUST respond with valid JSON matching this schema:
{
  "edges": [
    { "toRepoId": "<a repo id taken from the CANDIDATE LIST>", "kind": "code" | "runtime" | "build" | "api" | "data", "confidence": 0..1, "rationale": "short evidence-based explanation" }
  ]
}`;

export const SWE_AGENTS: ReadonlyArray<SweAgentDef> = [
  {
    description:
      'Explores a repository and trials setup, gates and preview commands before proposing configuration for review.',
    key: 'repo-onboarder',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Repository Onboarder',
    systemPrompt: REPO_ONBOARDER_PROMPT,
    toolKeys: ['bash', 'readFile', 'listDirectory'],
  },
  {
    description: 'Writes code in the workspace via the TDD loop.',
    key: 'implementer',
    modelSpec: 'anthropic/claude-opus-5-5',
    name: 'Implementer',
    systemPrompt: IMPLEMENTER_SYSTEM_PROMPT,
    toolKeys: IMPLEMENTER_TOOLS,
  },
  {
    description: 'Reviews diffs through the multi-agent review network.',
    key: 'reviewer',
    modelSpec: 'anthropic/claude-opus-5-5',
    name: 'Reviewer',
    systemPrompt: DOMAIN_LOGIC_REVIEWER_PROMPT,
  },
  {
    description: 'Decomposes work into an implementation plan.',
    key: 'planner',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Planner',
    systemPrompt: PLANNER_AGENT_PROMPT,
  },
  {
    description: 'Post-diff security gate — CRITICAL findings fail the activity.',
    key: 'securityReview',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Security Review',
    systemPrompt: SECURITY_REVIEW_PROMPT,
  },
  {
    description: 'Extracts success criteria from the work request.',
    key: 'validateContext',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Context Validator',
    systemPrompt: CONTEXT_VALIDATOR_PROMPT,
  },
  {
    description: 'Commits lessons to semantic memory.',
    key: 'commitToMemory',
    modelSpec: 'anthropic/claude-opus-5-5',
    name: 'Memory Committer',
    systemPrompt: MEMORY_SUMMARIZER_PROMPT,
  },
  {
    // Channel assistant (Phase 0): the shared, per-channel Slack assistant. Model-backed
    // so each channel can resolve its own model via the CHANNEL config tier; the
    // GLOBAL row seeded here is the default the cascade falls back to.
    description: 'Shared per-channel Slack teammate that answers @mentions in-thread.',
    key: 'channelAssistant',
    modelSpec: 'anthropic/claude-opus-5-5',
    name: 'Channel Assistant',
    systemPrompt: CHANNEL_ASSISTANT_PROMPT,
  },
  {
    // Evals P2 (RFC §9): the judge model MUST differ from the implementer's
    // (self-preference bias), so this is seeded with a cheaper, distinct model.
    // Not in MODEL_BACKED_AGENT_KEYS, so it doesn't gate worker boot; the rubric
    // is injected per-call as the system prompt (this base is a fallback).
    description: 'LLM-as-judge for eval rubric scoring (model differs from implementer).',
    key: 'evalJudge',
    modelSpec: 'anthropic/claude-haiku-4-5-20251001',
    name: 'Eval Judge',
    systemPrompt:
      'You are an impartial code-review judge. Score the candidate output against the ' +
      'provided rubric and return the requested JSON. Be calibrated and concise.',
  },
  {
    // Natural-language workflow authoring: turns a plain-language intent into a
    // valid WorkflowSpec. Model-backed (its own modelSpec) so it prices + gets a
    // model-config label, but intentionally NOT in MODEL_BACKED_AGENT_KEYS — no
    // workflow STEP resolves it, so it must not gate worker boot (resolved on
    // demand by the generateWorkflowSpec activity, like evalJudge).
    description: 'Generates a WorkflowSpec from a natural-language description.',
    key: 'workflowAuthor',
    modelSpec: 'anthropic/claude-opus-5-5',
    name: 'Workflow Author',
    systemPrompt: WORKFLOW_AUTHOR_PROMPT,
  },
  {
    // Inverse of workflowAuthor: summarizes an existing spec in plain language.
    // A cheaper model is plenty for read-and-describe; resolved on demand (not
    // in MODEL_BACKED_AGENT_KEYS, so it never gates worker boot).
    description: 'Explains an existing WorkflowSpec in plain language.',
    key: 'workflowExplainer',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Workflow Explainer',
    systemPrompt: WORKFLOW_EXPLAINER_PROMPT,
  },
  {
    // The dashboard's in-app assistant. Acts as the signed-in user through the
    // gateway's own routes, with a token bound to that user and one conversation
    // (`docs/history/in-app-assistant.md`). Resolved on demand by the conversation
    // workflow's turn activity, so not in MODEL_BACKED_AGENT_KEYS: it never gates
    // worker boot. Its tools are bound in code, like the memory tools.
    description: 'Answers questions in the dashboard panel, acting as the signed-in user.',
    key: 'appAssistant',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'App Assistant',
    systemPrompt: APP_ASSISTANT_PROMPT,
  },
  {
    // Content/Comms pack (Phase 2): drafts prose for document workspaces such as Notion.
    // Resolved on demand by the generic `agent` node, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description:
      'Drafts concise prose for a document workspace from source material and instructions.',
    key: 'contentWriter',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Content Writer',
    systemPrompt: CONTENT_WRITER_PROMPT,
  },
  {
    // Product pack (Phase 2): drafts issue descriptions from a brief for issue trackers.
    // Resolved on demand by the generic `agent` node, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description: 'Drafts a focused issue description from a brief for Linear or Jira.',
    key: 'issueDrafter',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Issue Drafter',
    systemPrompt: ISSUE_DRAFTER_PROMPT,
  },
  {
    // Content/Comms pack (Phase 2): checks drafts against brand voice, tone, and clarity.
    // Resolved on demand by the generic `agent` node, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description:
      'Reviews a draft for brand voice, clarity, and accessibility, returning a concise revision.',
    key: 'brandReviewer',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Brand Reviewer',
    systemPrompt: BRAND_REVIEWER_PROMPT,
  },
  {
    // Support/Ops pack (Phase 2): drafts responses to support tickets.
    // Resolved on demand by the generic `agent` node, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description: 'Drafts empathetic, policy-aware responses to support tickets.',
    key: 'supportResponder',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Support Responder',
    systemPrompt: SUPPORT_RESPONDER_PROMPT,
  },
  {
    // Product pack (Phase 2): turns a brief into structured product analysis.
    // Resolved on demand by the generic `agent` node, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description: 'Analyzes a problem brief and produces structured product thinking.',
    key: 'productAnalyst',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Product Analyst',
    systemPrompt: PRODUCT_ANALYST_PROMPT,
  },
  {
    // Product pack (Phase 2): drafts a lightweight PRD with acceptance criteria.
    // Resolved on demand by the generic `agent` node, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description: 'Drafts a focused PRD with testable acceptance criteria from product analysis.',
    key: 'prdWriter',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'PRD Writer',
    systemPrompt: PRD_WRITER_PROMPT,
  },
  {
    // Documentation pack: keeps a repository's markdown true to its code, through an agent run
    // that delivers a draft pull request. Resolved on demand, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description:
      'Updates or creates the markdown documentation of a repository so it matches the code, touching nothing else.',
    key: 'docsMaintainer',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Docs Maintainer',
    systemPrompt: DOCS_MAINTAINER_PROMPT,
  },
  {
    // Document review pack: reviews a document against criteria and returns graded, anchored
    // findings as JSON. Resolved on demand by the generic `agent` node, so it is not in
    // MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description:
      'Reviews a document against stated criteria and returns a readiness verdict with graded, located findings.',
    key: 'docReviewer',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Document Reviewer',
    systemPrompt: DOC_REVIEWER_PROMPT,
  },
  {
    // Document review pack: proposes an epic, ticket and sub-task structure from a reviewed
    // document, for a person to approve. Resolved on demand by the generic `agent` node, so it
    // is not in MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description:
      'Proposes an epic, tickets and sub-tasks from a reviewed document, as JSON for a person to approve.',
    key: 'ticketPlanner',
    modelSpec: 'anthropic/claude-sonnet-5-5',
    name: 'Ticket Planner',
    systemPrompt: TICKET_PLANNER_PROMPT,
  },
  {
    // P3 repo-dependency-graph: proposes LLM-inferred cross-repo edges for
    // human review. Cheap/fast model — same as evalJudge — since this is a
    // structured-classification task over a bounded candidate list, not
    // open-ended reasoning. Not in MODEL_BACKED_AGENT_KEYS: no workflow STEP
    // resolves it (it's called directly from the `inferRepoDependencies`
    // activity), so it must not gate worker boot — resolved on demand, like
    // evalJudge and workflowAuthor/workflowExplainer above.
    description: 'Infers likely cross-repo dependency edges from repo metadata for human review.',
    key: 'repoDependencyInferrer',
    modelSpec: 'anthropic/claude-haiku-4-5-20251001',
    name: 'Repo Dependency Inferrer',
    systemPrompt: REPO_DEPENDENCY_INFERRER_PROMPT,
  },
  {
    description: 'Security-focused sub-reviewer in the review network.',
    inheritsModelFrom: 'reviewer',
    key: 'securityReviewer',
    name: 'Security Reviewer',
    systemPrompt: SECURITY_AUDITOR_PROMPT,
  },
  {
    description: 'Domain-logic sub-reviewer in the review network.',
    inheritsModelFrom: 'reviewer',
    key: 'domainLogicReviewer',
    name: 'Domain Logic Reviewer',
    systemPrompt: DOMAIN_LOGIC_REVIEWER_PROMPT,
  },
  {
    description: 'Performance-focused sub-reviewer in the review network.',
    inheritsModelFrom: 'reviewer',
    key: 'performanceReviewer',
    name: 'Performance Reviewer',
    systemPrompt: PERFORMANCE_REVIEWER_PROMPT,
  },
  {
    description:
      'Adversary for agent runs: reviews the worker diff and final text against the task and returns a structured verdict. No tools.',
    inheritsModelFrom: 'reviewer',
    key: 'adversarialReviewer',
    name: 'Adversarial Reviewer',
    systemPrompt: ADVERSARIAL_REVIEWER_PROMPT,
    toolKeys: [],
  },
  {
    description: 'Breaks an epic into subtasks.',
    inheritsModelFrom: 'planner',
    key: 'decomposer',
    name: 'Decomposer',
    systemPrompt: DECOMPOSER_AGENT_PROMPT,
  },
  {
    description:
      'Digests the tracker ticket of a run, its parent issue and its newest comments into one typed summary. No tools.',
    inheritsModelFrom: 'planner',
    key: 'ticketContextGatherer',
    name: 'Ticket Context Gatherer',
    systemPrompt: TICKET_CONTEXT_GATHERER_PROMPT,
  },
  {
    description: 'Consolidates clusters of similar lessons into generalised insights.',
    inheritsModelFrom: 'commitToMemory',
    key: 'lessonConsolidator',
    name: 'Lesson Consolidator',
    systemPrompt: LESSON_CONSOLIDATOR_PROMPT,
  },
  {
    description: 'Fixes CI failures on the implementer branch.',
    inheritsModelFrom: 'implementer',
    key: 'ciFixer',
    name: 'CI Fixer',
    systemPrompt: CI_FIX_SYSTEM_PROMPT,
    toolKeys: IMPLEMENTER_TOOLS,
  },
  {
    description: 'Addresses review findings on the implementer branch.',
    inheritsModelFrom: 'implementer',
    key: 'reviewFixer',
    name: 'Review Fixer',
    systemPrompt: REVIEW_FIX_SYSTEM_PROMPT,
    toolKeys: IMPLEMENTER_TOOLS,
  },
  {
    description: 'Fixes quality-gate failures on the implementer branch.',
    inheritsModelFrom: 'implementer',
    key: 'gateFixer',
    name: 'Gate Fixer',
    systemPrompt: GATE_FIX_SYSTEM_PROMPT,
    toolKeys: IMPLEMENTER_TOOLS,
  },
  {
    description: 'Resolves merge conflicts when rebasing the implementer branch.',
    inheritsModelFrom: 'implementer',
    key: 'mergeConflictResolver',
    name: 'Merge Conflict Resolver',
    systemPrompt: MERGE_CONFLICT_RESOLVER_PROMPT,
    toolKeys: IMPLEMENTER_TOOLS,
  },
  // ── PRD workflow agents ────────────────────────────────────────────────────
  {
    description: 'Analyzes a PRD for engineering readiness: gaps, ambiguities, missing NFRs.',
    inheritsModelFrom: 'planner',
    key: 'prdAnalyst',
    name: 'PRD Analyst',
    systemPrompt: PRD_ANALYST_PROMPT,
  },
  {
    description: 'Decomposes a PRD into epics and stories with acceptance criteria.',
    inheritsModelFrom: 'planner',
    key: 'prdDecomposer',
    name: 'PRD Decomposer',
    systemPrompt: PRD_DECOMPOSER_PROMPT,
  },
  // ── In-app assistant ───────────────────────────────────────────────────────
  {
    // Names an assistant conversation from the person's first messages, alongside the turn
    // (`nameAssistantConversation`). A few words of output, so the cheap model, like evalJudge;
    // admins set another in the agent library. Resolved on demand and best-effort, so not in
    // MODEL_BACKED_AGENT_KEYS: a missing credential costs a title, never a reply or worker boot.
    description: 'Names an in-app assistant conversation from its first messages. No tools.',
    key: 'assistantTitler',
    modelSpec: 'anthropic/claude-haiku-4-5-20251001',
    name: 'Assistant Titler',
    systemPrompt: ASSISTANT_TITLER_PROMPT,
  },
  {
    // Titles an agent run from its prompt after launch (`nameAgentRun`), because an agent run has
    // no label and lists would show the whole prompt. A few words of output, so the cheap model;
    // resolved on demand and best-effort, so not in MODEL_BACKED_AGENT_KEYS: a missing credential
    // costs a title (the list falls back to the prompt), never a run.
    description: 'Titles an agent run from its launch prompt. No tools.',
    key: 'runTitler',
    modelSpec: 'anthropic/claude-haiku-4-5-20251001',
    name: 'Run Titler',
    systemPrompt: RUN_TITLER_PROMPT,
  },
  // ── Orchestration ──────────────────────────────────────────────────────────
  {
    // Talks to the launcher and records intents (spawn, message, cancel, request a repository)
    // that fixed workflow code validates and applies. No workspace tools and no MCP binding:
    // repository knowledge comes from read-only child agents. Platform machinery, so it is on
    // NON_LAUNCHABLE_AGENT_KEYS. Resolved by the orchestration workflow's turn activity.
    description:
      'Turns a task into sub-agent runs by recording intents that platform code validates and applies. No workspace tools.',
    key: 'orchestrator',
    modelSpec: 'anthropic/claude-opus-5-5',
    name: 'Orchestrator',
    systemPrompt: ORCHESTRATOR_PROMPT,
    toolKeys: [],
  },
  // ── CI failure triage ──────────────────────────────────────────────────────
  {
    // Classifies a failed GitHub Actions run from its logs into a typed verdict that fixed
    // workflow code routes on (`triageCiFailure`). No tools: it only reads what it is given.
    description:
      'Diagnoses a failed CI workflow run from its logs and says whether a code fix applies.',
    inheritsModelFrom: 'planner',
    key: 'ciTriager',
    name: 'CI Triager',
    systemPrompt: CI_TRIAGER_PROMPT,
  },
  // ── Incident triage ────────────────────────────────────────────────────────
  {
    // Diagnoses a PagerDuty incident against a throwaway checkout of the repository
    // (`incident-triage`). Read-only tools: the checkout is discarded, and a fix, when the
    // template attempts one, is the implementer's. Resolved on demand by the generic `agent`
    // node, so it is not in MODEL_BACKED_AGENT_KEYS and does not gate worker boot.
    description:
      'Diagnoses a PagerDuty incident against the repository and says whether a code fix applies.',
    inheritsModelFrom: 'planner',
    key: 'incidentTriager',
    name: 'Incident Triager',
    systemPrompt: INCIDENT_TRIAGER_PROMPT,
    toolKeys: ['readFile', 'listDirectory', 'bash'],
  },
  {
    // Drafts a resolved PagerDuty incident's postmortem against a throwaway checkout
    // (`incident-postmortem`). Read-only tools, resolved on demand by the generic `agent` node
    // like the triager.
    description:
      'Drafts a blameless postmortem for a resolved PagerDuty incident from its timeline and notes.',
    inheritsModelFrom: 'planner',
    key: 'incidentPostmortemWriter',
    name: 'Incident Postmortem Writer',
    systemPrompt: INCIDENT_POSTMORTEM_WRITER_PROMPT,
    toolKeys: ['readFile', 'listDirectory', 'bash'],
  },
  // ── Pull-request feedback ──────────────────────────────────────────────────
  {
    // Writes the reply reviewers see for a feedback round (respondToPrFeedback): a summary
    // and one outcome per labelled thread. No tools: it only reads what it is given.
    description: 'Reports a pull-request feedback round to its reviewers.',
    inheritsModelFrom: 'planner',
    key: 'prFeedbackResponder',
    name: 'PR Feedback Responder',
    systemPrompt: PR_FEEDBACK_RESPONDER_PROMPT,
  },
  // ── Pull-request titles ────────────────────────────────────────────────────
  {
    // Picks the Conventional Commits type and summary of a pull request title when a repository's
    // format is `conventional` and no type is fixed (`resolvePrTitle`). A few words of output, so
    // the cheap model; resolved on demand and best-effort, so not in MODEL_BACKED_AGENT_KEYS: a
    // missing credential costs a title's type (it falls back to `chore`), never a run.
    description:
      'Classifies a change and summarises it for a Conventional Commits PR title. No tools.',
    key: 'prTitler',
    modelSpec: 'anthropic/claude-haiku-4-5-20251001',
    name: 'PR Titler',
    systemPrompt: PR_TITLER_PROMPT,
  },
  {
    // Launch-time generation: ranks the templates a requester may launch for a stated goal. Its
    // output is intersected with the supplied ids by the activity, so template text can only
    // reorder. Resolved on demand (not in MODEL_BACKED_AGENT_KEYS), so it never gates worker boot.
    description: 'Ranks launchable workflow templates for a stated goal. No tools.',
    key: 'runPlanRouter',
    modelSpec: 'anthropic/claude-haiku-4-5-20251001',
    name: 'Run Plan Router',
    systemPrompt: RUN_PLAN_ROUTER_PROMPT,
  },
];

/** Build `agentKey → [{ skillName, sortOrder }]` from the built-in skill assignments. */
function skillsByAgentKey(): Map<string, Array<{ name: string; sortOrder: number }>> {
  const map = new Map<string, Array<{ name: string; sortOrder: number }>>();
  for (const skill of BUILTIN_SKILLS) {
    for (const a of skill.assignments) {
      const list = map.get(a.role) ?? [];
      list.push({ name: skill.name, sortOrder: a.sortOrder });
      map.set(a.role, list);
    }
  }
  return map;
}

/**
 * Seeded model defaults this file used to ship, mapped to the default that
 * replaced them. A GLOBAL built-in Agent whose latest version still carries the
 * old value — and whose key now defaults to the mapped value — is an untouched
 * seed, so {@link syncAgents} moves it forward. Any other value is an admin's
 * choice and is never rewritten.
 */
export const PREVIOUS_DEFAULT_MODEL_SPECS: Readonly<Record<string, string>> = {
  'anthropic/claude-opus-4-8': 'anthropic/claude-opus-5-5',
  'anthropic/claude-sonnet-4-6': 'anthropic/claude-sonnet-5-5',
};

/**
 * sha256 (hex) of each system prompt a built-in agent used to ship, by agent key. A GLOBAL
 * built-in Agent whose latest version still stores one of these verbatim is an untouched seed, so
 * {@link syncAgents} moves it onto the current prompt as a new version. A prompt an admin edited
 * hashes to none of them and is never rewritten. Hashes, not text: the outgoing prompts are large
 * and nothing else needs them. When a release changes a built-in prompt, add the sha256 of the
 * outgoing text here (`createHash('sha256').update(promptText).digest('hex')`); otherwise a
 * seeded deployment keeps the old prompt, because the stored prompt wins over the shipped one.
 */
export const PREVIOUS_BUILTIN_AGENT_PROMPT_HASHES: Readonly<Record<string, readonly string[]>> = {
  appAssistant: ['d5a52c2596f39753b18d3bd46d4ba06da99208eb846d7b6bb76cf71111ddef29'],
  assistantTitler: ['067c7e378495f75ae9741d60fb480e61fcefb2f2c188f1bce4a58fd2135dc91d'],
  ciFixer: ['a1de7455bfcb61856f077fee7fe27ffbc674150a70b7a6544413d8cad89b8445'],
  gateFixer: ['21e99af8ceb834b11ff55af708f21a545c32a33ea12b83e9c8176f8770d296cb'],
  orchestrator: ['cced4724ca2ad96ebd96b6e3811be29fa310c76258415c04f6ac2c358f3c217c'],
  'repo-onboarder': ['084076167240a25d2e7572752ac004e42b7712954dbd7ab84a254d8edd926f71'],
  reviewFixer: ['30479b30fb05ea6073bf0de6fc19c411d543cb75886ace24d31eb6db05ab0ef3'],
  validateContext: ['952cb18ee5c2f12a216ec4b15490f492dd17a11814af8e28987d7863c0b8bc50'],
  workflowAuthor: [
    'c3c88e3157e74a9ffc9be506d7317b6ed68a3cf9c61b2c6bf5c29f7e1a94c16a',
    '6cc360b27d30efb34e4a0b084148e4e022b5da3aeb45bc586515d1a14f269ebb',
    'd531a81229fa5bec871606869fef2454e22cf94de09f774b5b271298521b4037',
  ],
  workflowExplainer: ['4ca25fbd0ca975380190be914a35bf813dedf4238418a4c39d0239e7fe156065'],
};

function promptHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The columns of an `Agent` row that {@link firstDifferenceFromSeed} reads. */
export interface SeedComparableAgentRow {
  channelId: string | null;
  harnessProfiles: string[];
  inheritsModelFrom: string | null;
  key: string;
  mcpConnectionId: string | null;
  orgId: string | null;
  runtime: string | null;
  scope: string;
  skillRefs: { skill: { name: string }; sortOrder: number }[];
  systemPrompt: string | null;
  teamId: string | null;
  toolKeys: unknown;
  workflowTemplateId: string | null;
}

/**
 * The first way an `Agent` row differs from the seeded definition `seed`, or null when its content
 * is the seed's: GLOBAL with no owner, the seeded system prompt (or one of its previous hashes),
 * the same tool keys and skill refs as sets, and no MCP binding, runtime, harness profile or model
 * inheritance beyond the seed's. The model, credential and reasoning are not compared. Provenance
 * flags are not read: an edit, a model migration or a bundle install can set or keep them without
 * the content being the seed's.
 */
export function firstDifferenceFromSeed(
  row: SeedComparableAgentRow | null,
  seed: SweAgentDef
): string | null {
  if (row === null) {
    return 'resolved agent row not found';
  }
  const owners = [
    ['teamId', row.teamId],
    ['orgId', row.orgId],
    ['channelId', row.channelId],
    ['workflowTemplateId', row.workflowTemplateId],
  ] as const;
  if (row.key !== seed.key) {
    return 'key';
  }
  if (row.scope !== 'GLOBAL') {
    return 'scope';
  }
  const owned = owners.find(([, value]) => value !== null);
  if (owned) {
    return owned[0];
  }
  const previous = PREVIOUS_BUILTIN_AGENT_PROMPT_HASHES[seed.key] ?? [];
  const promptIsSeed =
    row.systemPrompt === seed.systemPrompt ||
    (!!row.systemPrompt && previous.includes(promptHash(row.systemPrompt)));
  if (!promptIsSeed) {
    return 'systemPrompt';
  }
  if (!sameSet(row.toolKeys, seed.toolKeys ?? null)) {
    return 'toolKeys';
  }
  if (row.mcpConnectionId !== null) {
    return 'mcpConnectionId';
  }
  if (row.runtime !== null) {
    return 'runtime';
  }
  if (row.harnessProfiles.length > 0) {
    return 'harnessProfiles';
  }
  if (row.inheritsModelFrom !== (seed.inheritsModelFrom ?? null)) {
    return 'inheritsModelFrom';
  }
  const wanted = (skillsByAgentKey().get(seed.key) ?? []).map((s) => `${s.name}:${s.sortOrder}`);
  const have = row.skillRefs.map((ref) => `${ref.skill.name}:${ref.sortOrder}`);
  if (!sameSet(have, wanted)) {
    return 'skillRefs';
  }
  return null;
}

/** Equality of two string lists as sets (order is not meaningful), `null` equal only to `null`. */
function sameSet(actual: unknown, expected: readonly string[] | null): boolean {
  if (expected === null || actual === null) {
    return expected === actual;
  }
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    return false;
  }
  const have = [...actual].map(String).sort();
  const want = [...expected].sort();
  return want.every((value, index) => have[index] === value);
}

type AgentRow = NonNullable<Awaited<ReturnType<PrismaClient['agent']['findFirst']>>>;

/**
 * Move an untouched seeded Agent onto its key's current default model and system prompt. Cuts a
 * new version rather than editing in place, exactly as the agent library does
 * for an admin's model change: a run pins the GLOBAL version it started on
 * (`WorkflowRun.agentVersions`), so rewriting that version would swap the model
 * under an in-flight run. Returns the row later syncing should target.
 */
async function migrateSeededDefaults(
  prisma: PrismaClient,
  def: SweAgentDef,
  current: AgentRow
): Promise<AgentRow> {
  if (!current.isActive || !current.isBuiltIn) {
    return current;
  }
  const modelStale =
    !!def.modelSpec &&
    current.modelSpec !== null &&
    PREVIOUS_DEFAULT_MODEL_SPECS[current.modelSpec] === def.modelSpec;
  // Only a stored prompt that is exactly a previous built-in one: an admin's edit matches none.
  const previousHashes = PREVIOUS_BUILTIN_AGENT_PROMPT_HASHES[def.key] ?? [];
  const promptStale =
    !!current.systemPrompt &&
    current.systemPrompt !== def.systemPrompt &&
    previousHashes.includes(promptHash(current.systemPrompt));
  if (!modelStale && !promptStale) {
    return current;
  }
  return prisma.$transaction(async (tx) => {
    // A deactivation writes no version, so it can land between the read above and this write — and
    // the new version would switch a lineage an admin had just switched off back on. This is the
    // same lock the gateway's agent library takes, and the activation is re-read under it.
    await lockAgentLineage(tx, current);
    const head = await activeLineageHead(tx, current);
    if (!head?.isActive || head.version !== current.version) {
      return current;
    }
    const next = await tx.agent.create({
      data: {
        adversaryKey: current.adversaryKey,
        adversaryRounds: current.adversaryRounds,
        adversaryRunTests: current.adversaryRunTests,
        adversaryTools: current.adversaryTools,
        adversaryVerifierKey: current.adversaryVerifierKey,
        adversaryVerify: current.adversaryVerify,
        channelId: current.channelId,
        credentialId: current.credentialId,
        description: current.description,
        harnessProfiles: current.harnessProfiles,
        inheritsModelFrom: current.inheritsModelFrom,
        isActive: true,
        isBuiltIn: current.isBuiltIn,
        isVerified: current.isVerified,
        key: current.key,
        mcpConnectionId: current.mcpConnectionId,
        modelSpec: modelStale && def.modelSpec ? def.modelSpec : current.modelSpec,
        name: current.name,
        orgId: current.orgId,
        origin: current.origin,
        // An admin's runtime and reasoning choices survive a default-model move like
        // every other field.
        reasoning: current.reasoning,
        runtime: current.runtime,
        scope: current.scope,
        systemPrompt: promptStale ? def.systemPrompt : current.systemPrompt,
        teamId: current.teamId,
        toolKeys: current.toolKeys ?? undefined,
        version: current.version + 1,
        workflowTemplateId: current.workflowTemplateId,
      },
    });
    const refs = await tx.agentSkillRef.findMany({
      orderBy: { sortOrder: 'asc' },
      select: { skillId: true, sortOrder: true },
      where: { agentId: current.id },
    });
    if (refs.length > 0) {
      await tx.agentSkillRef.createMany({
        data: refs.map((ref) => ({ agentId: next.id, ...ref })),
      });
    }
    return next;
  });
}

/**
 * Create-if-missing for the built-in GLOBAL agents. An existing agent is the
 * admin's: its versions, activation and skill refs are never rewritten here.
 * The one exception is an untouched seed — a latest version still carrying a
 * model or prompt this file used to ship — which {@link migrateSeededDefaults} moves
 * onto the new default as a NEW version, leaving the old one for run pins.
 *
 * Skill refs are attached when the agent is created, and — for an existing
 * agent — only for built-in skills that `syncSkills` created in this same run
 * (`newSkillNames`). A ref to a skill that already existed and is missing now
 * was removed by an admin, and re-adding it on every boot would undo that. A
 * migrated version copies its predecessor's refs, so it keeps those removals.
 */
async function syncAgents(prisma: PrismaClient, newSkillNames: ReadonlySet<string>): Promise<void> {
  const skillMap = skillsByAgentKey();
  for (const def of SWE_AGENTS) {
    // The newest version, deterministically — not whichever row the planner
    // returns first. It has to be the true latest, not merely an active one:
    // the model migration cuts `version + 1` from this row, and anything older
    // would collide with a version that already exists.
    let agent = await prisma.agent.findFirst({
      orderBy: { version: 'desc' },
      where: { key: def.key, scope: 'GLOBAL', teamId: null, workflowTemplateId: null },
    });
    const created = !agent;
    if (!agent) {
      agent = await prisma.agent.create({
        data: {
          description: def.description,
          inheritsModelFrom: def.inheritsModelFrom ?? null,
          isBuiltIn: true,
          isVerified: true,
          key: def.key,
          modelSpec: def.modelSpec ?? null,
          name: def.name,
          origin: SWE_ORIGIN,
          scope: 'GLOBAL',
          systemPrompt: def.systemPrompt,
          toolKeys: def.toolKeys ?? undefined,
          version: 1,
        },
      });
    } else {
      if (!agent.systemPrompt) {
        // One-time migration: backfill systemPrompt for existing rows that predate
        // this change. Skipped once an admin has set a custom value.
        agent = await prisma.agent.update({
          data: { systemPrompt: def.systemPrompt },
          where: { id: agent.id },
        });
      }
      agent = await migrateSeededDefaults(prisma, def, agent);
    }

    for (const want of skillMap.get(def.key) ?? []) {
      if (!created && !newSkillNames.has(want.name)) {
        continue;
      }
      const skill = await prisma.skill.findFirst({
        where: { isBuiltIn: true, name: want.name },
      });
      if (!skill) {
        continue;
      }
      const existingRef = await prisma.agentSkillRef.findFirst({
        where: { agentId: agent.id, skillId: skill.id },
      });
      if (!existingRef) {
        await prisma.agentSkillRef.create({
          data: { agentId: agent.id, skillId: skill.id, sortOrder: want.sortOrder },
        });
      }
    }
  }
}

/**
 * Earlier built-in descriptions, by current template name.
 *
 * Sync never overwrites a template's description, because an admin may have
 * edited it. A row still carrying one of these exact strings was never edited,
 * so it is safe to bring up to date — same rule as the `systemPrompt` backfill
 * in {@link syncAgents}.
 */
export const SUPERSEDED_TEMPLATE_DESCRIPTIONS: Readonly<Record<string, readonly string[]>> = {
  [CHANNEL_ASSISTANT_TEMPLATE_NAME]: [
    'Observability shell for channel-assistant turns and ambient digests. ' +
      'Not interpreted — a lightweight run is created per channel turn so its ' +
      'agent traces (LLM calls) are visible in the run viewer.',
  ],
  'agent-reviewed-pr': [
    'Implement, run the automated review network (up to 3 attempts), open a PR, then wait for CI. No human approval steps, and it never merges: the run ends when CI is green and the pull request waits for a person. Use this when the agent review loop is a sufficient quality gate before a PR.',
    'Implement, run the automated review network (up to 3 attempts), open a PR, then wait ' +
      'for CI. Fully automated — no human approval steps. Use this when the agent review ' +
      'loop is sufficient quality gate before a PR.',
  ],
  'approve-before-pr': [
    'Implement, run tests, then require explicit human approval before opening the PR. Useful when a human must sign off on every change before it becomes visible to reviewers.',
  ],
  'code-and-ci': [
    'Fully automated: implement, run lint + typecheck + tests locally, open a PR, then loop on CI failures (fetch logs → fix → push) up to 3 times. No review network, no human approval. Use for low-risk, well-tested codebases.',
  ],
  'consensus-review': [
    'Implement, open the PR and wait for CI (a failing CI is fixed by the agent: 2 fix attempts, and a third failure fails the run), then run two independent agent review-network calls in parallel (fanOut with concurrency=2) on the code that passed CI. Both reviewers must approve; if either rejects the agent addresses the combined feedback, CI runs again, and both reviewers run again (up to 3 rounds). Demonstrates fanOut for parallel quality gates rather than parallel work.',
    'Run two independent agent review-network calls in parallel (fanOut with concurrency=2). Both reviewers must approve before the PR opens; if either rejects the agent addresses the combined feedback and tries again (up to 3 rounds). Demonstrates fanOut for parallel quality gates rather than parallel work.',
  ],
  'db-migration-dry-run': [
    'Implement the migration code, execute a dry-run inside an ephemeral container to preview the SQL, then require a human to review and approve the plan before the PR is opened. Demonstrates the shell node paired with humanApproval contextFrom.',
  ],
  'dependency-update': [
    'Implement the dependency update, run the full test suite, open a PR, then loop on CI failures (fetch logs → fix → push) up to 3 times. Skips the review network — tests and CI are the quality gate for mechanical dep bumps.',
  ],
  'external-approval-gate': [
    'Implement, run the agent review loop, open a PR, wait for CI, then pause for a deployment-gate signal from an external system (CD pipeline, change-management board). The gate signal carries an approval flag; rejection or timeout terminates the run.',
  ],
  'fully-supervised': [
    'The kitchen-sink supervised workflow: collect requirements upfront, implement, show the diff for review, let the reviewer decide whether to apply their notes, then require final approval before the PR is opened. Demonstrates all four HITL node types in sequence.',
  ],
  hotfix: [
    'Fastest possible path from ticket to open PR. Implement, run lint + typecheck (in warn mode so they never block), then open the PR immediately — no review network, no CI wait, no human approval. Intended for P0 production incidents only.',
  ],
  'human-code-review': [
    'Implement, lint, typecheck, then show the diff to a human reviewer before opening the PR. The reviewer can leave notes and the agent will address them, or approve the diff as-is.',
  ],
  'model-catalog-refresh': [
    "Keep the built-in model catalog current: list each provider's live model ids through the platform, read the official pricing pages, update BUILTIN_MODELS with a cited source for every changed price, and open a DRAFT pull request for a person to review. Uncertain figures are left unchanged and called out. A run with nothing to change, or whose previous pull request is still open, opens none. Point it at your auto-swe fork and schedule it.",
  ],
  'notion-content-draft': [
    'Read a Notion source page, draft a short update with the content writer, and append it to a target Notion page.',
  ],
  'parallel-fan-out': [
    'Validate context, split the work into three parallel branches (feature implementation, tests, documentation), merge them into one integration branch (resolving conflicts with the merge-conflict agent if needed), then open a single PR. Each branch runs an isolated executeImplementation agent. Demonstrates the fanOut node with concurrency=3, pluck, and merge.',
  ],
  'scope-clarification': [
    'Ask a human for additional context before the agent starts implementing. Useful for tickets whose descriptions are intentionally vague or too high-level for the agent to act on without guidance.',
  ],
  'security-triage': [
    'Implement, run a vulnerability scan, then ask a human how to proceed. Three paths: fix the issues immediately, accept the risk and open the PR anyway, or abandon the change entirely.',
  ],
  'staged-deploy-signals': [
    'Implement, review (up to 3 agent attempts), open PR, wait for CI, then pause for a staging-deploy signal and finally a production-monitoring signal. Models a canary/release-train pipeline where each promotion stage must be explicitly confirmed by an external system before proceeding.',
  ],
  'ticket-to-merge': ['Default engineering workflow (parity with hardcoded EngineeringWorkflow).'],
  'tiered-escalation': [
    'After implementation, a human categorises the change risk (low / medium / high). Low-risk changes go straight to PR; medium require senior sign-off; high-risk changes require team-lead approval with a 48-hour window.',
  ],
};

/** The `connectionId` property built-in input schemas shipped before the run form had connection pickers. */
const UUID_CONNECTION_ID = { format: 'uuid', type: 'string' } as const;

/**
 * Input schemas earlier releases shipped, by current template name.
 *
 * Sync never overwrites a template's `inputSchema` an admin may have edited
 * (the admin API can PATCH it). A row still holding exactly one of these, by
 * {@link canonicalJson}, was never edited, so it is moved onto the schema this
 * release ships — the same rule as {@link PREVIOUS_DEFAULT_MODEL_SPECS}. When a
 * release changes a built-in template's `inputSchema`, add the outgoing value
 * here; otherwise an existing deployment keeps the old one: a new option never
 * reaches a schema-driven form, and a newly required key fails every launch
 * that omits it.
 */
export const PREVIOUS_BUILTIN_INPUT_SCHEMAS: Readonly<Record<string, readonly InputSchema[]>> = {
  'create-issue': [
    {
      properties: {
        connectionId: UUID_CONNECTION_ID,
        description: { type: 'string' },
        projectKey: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['connectionId', 'title'],
      type: 'object',
    },
  ],
  'create-issue-from-brief': [
    {
      properties: {
        brief: { type: 'string' },
        connectionId: UUID_CONNECTION_ID,
        instructions: { type: 'string' },
        projectKey: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['connectionId', 'title', 'brief'],
      type: 'object',
    },
  ],
  'notion-content-draft': [
    {
      properties: {
        connectionId: UUID_CONNECTION_ID,
        instructions: { type: 'string' },
        sourcePageId: { type: 'string' },
        targetPageId: { type: 'string' },
      },
      required: ['connectionId', 'sourcePageId', 'targetPageId'],
      type: 'object',
    },
    // What main shipped once the run form had connection pickers, before `brandReview`.
    {
      properties: {
        connectionId: { connectionType: 'notion', type: 'connection' },
        instructions: { type: 'string' },
        sourcePageId: { type: 'string' },
        targetPageId: { type: 'string' },
      },
      required: ['connectionId', 'sourcePageId', 'targetPageId'],
      type: 'object',
    },
  ],
  'product-prd-draft': [
    {
      properties: {
        brief: { type: 'string' },
        connectionId: UUID_CONNECTION_ID,
        instructions: { type: 'string' },
        sourcePageId: { type: 'string' },
        targetPageId: { type: 'string' },
      },
      required: ['brief', 'connectionId', 'targetPageId'],
      type: 'object',
    },
  ],
  'send-slack-update': [
    {
      properties: {
        channelId: { type: 'string' },
        connectionId: UUID_CONNECTION_ID,
        message: { type: 'string' },
      },
      required: ['channelId', 'connectionId', 'message'],
      type: 'object',
    },
  ],
  'ticket-to-merge': [
    {
      properties: {
        // A frozen record of what a past release shipped: never derived from a live constant.
        budget: { enum: ['STANDARD', 'LARGE', 'EPIC'], type: 'string' },
        connectionId: UUID_CONNECTION_ID,
        description: { type: 'string' },
        ticketId: { type: 'string' },
      },
      required: ['ticketId', 'connectionId', 'description'],
      type: 'object',
    },
  ],
  'zendesk-ticket-reply': [
    {
      properties: {
        connectionId: UUID_CONNECTION_ID,
        instructions: { type: 'string' },
        public: { type: 'boolean' },
        ticketId: { type: 'string' },
      },
      required: ['connectionId', 'ticketId'],
      type: 'object',
    },
  ],
};

/**
 * Built-in templates an earlier release shipped with NO input schema and that ship one now.
 *
 * For every other built-in a NULL `inputSchema` on a template whose spec is unchanged is an
 * admin's clear and is kept. For these, NULL is also exactly what the earlier release seeded, so
 * the two cannot be told apart, and the shipped schema is filled in: without it an existing
 * deployment's row never gets the schema (sync fills a NULL only when it appends a new spec
 * version), and the automation engine refuses a template with none. The fill happens on the same
 * terms as {@link PREVIOUS_BUILTIN_INPUT_SCHEMAS}: only on a template active on its latest
 * built-in version with no A/B experiment running, and only while the row still holds NULL.
 *
 * The cost: an admin who clears one of these schemas has it filled again at the next boot. To opt
 * out, set a different schema, or activate a version of your own. Add a name here only in the
 * release that first gives that template a schema; once it ships one, a later change to it goes
 * in {@link PREVIOUS_BUILTIN_INPUT_SCHEMAS} instead.
 */
export const BUILTIN_TEMPLATES_PREVIOUSLY_WITHOUT_INPUT_SCHEMA: ReadonlySet<string> = new Set([
  'vulnerability-remediation',
]);

async function syncTemplates(prisma: PrismaClient): Promise<void> {
  for (const tmpl of BUILTIN_TEMPLATES) {
    // Legacy SWE templates predate the column and expect a git workspace.
    await syncBuiltinTemplate(prisma, {
      ...tmpl,
      workspaceProvider: tmpl.workspaceProvider ?? 'git_repo',
    });
  }
  await retireBuiltinTemplates(prisma);
}

/**
 * Built-in templates that no longer ship, by name, with the template that replaces each.
 *
 * Dropping a template from {@link BUILTIN_TEMPLATES} alone leaves its row in every database that
 * ever seeded it, still ACTIVE and still in the picker. Listing it here makes sync archive that
 * row, on the terms of {@link retireBuiltinTemplates}. Rows are never deleted: runs and versions
 * reference them with restricting foreign keys.
 */
export const RETIRED_BUILTIN_TEMPLATES: Readonly<Record<string, { replacedBy: string }>> = {
  'notion-content-brand-review': { replacedBy: 'notion-content-draft' },
};

/**
 * Archive the retired built-in templates ({@link RETIRED_BUILTIN_TEMPLATES}) a database still has.
 *
 * A row is archived only when nobody has taken it over: a GLOBAL row (a team's copy is the team's),
 * not the default template, running no A/B experiment, still ACTIVE, and active on the latest
 * built-in version (no author on it) — the same test that lets a changed built-in advance. Any
 * other GLOBAL row is left as it is and a warning names it and its replacement. Runs in flight and
 * runs that pinned a version are unaffected: archiving changes the row's status only, and the
 * template picker lists ACTIVE templates only.
 */
async function retireBuiltinTemplates(prisma: PrismaClient): Promise<void> {
  for (const [name, { replacedBy }] of Object.entries(RETIRED_BUILTIN_TEMPLATES)) {
    const row = await prisma.workflowTemplate.findFirst({ where: { name, teamId: null } });
    if (!row || row.status === 'ARCHIVED') {
      continue;
    }
    const versions = await prisma.workflowTemplateVersion.findMany({
      orderBy: { version: 'asc' },
      select: { createdBy: true, generatedBy: true, version: true },
      where: { templateId: row.id },
    });
    const latestBuiltin = versions
      .filter((v) => v.createdBy == null && v.generatedBy == null)
      .at(-1);
    const untouched =
      row.status === 'ACTIVE' &&
      !row.isDefault &&
      (row.experimentSplit ?? 0) === 0 &&
      latestBuiltin !== undefined &&
      row.activeVersion === latestBuiltin.version;
    if (!untouched || !latestBuiltin) {
      warnRetirementOnce(
        `${name}:left`,
        `[syncBuiltins] '${name}' is retired in favour of '${replacedBy}' but was left as it is: ` +
          'it is the default template, runs an A/B experiment, is not active, or an admin moved ' +
          'it off its built-in version. Archive it by hand when it is no longer needed.'
      );
      continue;
    }
    // Live triggers resolve their template by id and refuse an archived one, so archiving a row
    // one still points at would silently stop it. Leave it active until the owner repoints it.
    const references = await liveTemplateReferences(prisma, row);
    if (references.length > 0) {
      warnRetirementOnce(
        `${name}:referenced`,
        `[syncBuiltins] '${name}' is retired in favour of '${replacedBy}' but was left ACTIVE: ` +
          `it is still referenced by ${references.join(', ')}. Repoint those at ` +
          `'${replacedBy}', then archive it by hand.`
      );
      continue;
    }
    // Conditional on the row still being what we read, so an admin's concurrent change wins.
    await prisma.workflowTemplate.updateMany({
      data: { status: 'ARCHIVED' },
      where: {
        activeVersion: latestBuiltin.version,
        id: row.id,
        isDefault: false,
        status: 'ACTIVE',
        teamId: null,
      },
    });
  }
}

/** Retirement warnings already logged by this process, so a boot does not repeat itself. */
const retirementWarned = new Set<string>();

/** Test seam: forget which retirement warnings were logged. */
export function resetRetirementWarnings(): void {
  retirementWarned.clear();
}

function warnRetirementOnce(key: string, message: string): void {
  if (retirementWarned.has(key)) {
    return;
  }
  retirementWarned.add(key);
  console.warn(message);
}

/**
 * The kinds of live trigger that still point at a template row: an automation, a schedule, a
 * template webhook, a service principal allowed to run it. Empty when nothing does.
 */
async function liveTemplateReferences(
  prisma: PrismaClient,
  row: { id: string; webhookToken?: string | null }
): Promise<string[]> {
  const kinds: string[] = [];
  if (await prisma.automation.findFirst({ select: { id: true }, where: { templateId: row.id } })) {
    kinds.push('an automation');
  }
  if (
    await prisma.scheduledWorkRequest.findFirst({
      select: { id: true },
      where: { templateId: row.id },
    })
  ) {
    kinds.push('a schedule');
  }
  if (row.webhookToken) {
    kinds.push('a template webhook');
  }
  if (
    await prisma.servicePrincipal.findFirst({
      select: { id: true },
      where: { templateIds: { has: row.id } },
    })
  ) {
    kinds.push('a service principal');
  }
  return kinds;
}

/** JSON with object keys sorted, so a `jsonb` round trip compares equal. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v as Record<string, unknown>)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]])
        )
      : v
  );
}

/**
 * The `inputSchema` write that moves a built-in template from a schema an
 * earlier release shipped onto the one this release ships, or nothing when the
 * stored value is current, unset, or not one a release shipped (an admin's).
 */
function shippedInputSchemaUpdate(
  name: string,
  stored: unknown,
  shipped: object | undefined
): { inputSchema: object } | Record<string, never> {
  if (stored == null || !shipped) {
    return {};
  }
  const current = canonicalJson(stored);
  if (current === canonicalJson(shipped)) {
    return {};
  }
  const previous = PREVIOUS_BUILTIN_INPUT_SCHEMAS[name] ?? [];
  return previous.some((schema) => canonicalJson(schema) === current)
    ? { inputSchema: shipped }
    : {};
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2002';
}

/**
 * Sync one built-in GLOBAL template without overwriting what an admin owns.
 *
 * - **Missing** → create it at v1, ACTIVE. It becomes the global default only
 *   when the definition asks for it AND no global default exists yet: there is
 *   never a second one.
 * - **Present** → `status`, `isDefault` and `activeVersion` are the admin's and
 *   are left alone, and no existing version is rewritten (a run pins its
 *   version; rewriting v1 in place changed the graph under it).
 * - **Built-in spec changed** → append a NEW version. A built-in version is one
 *   with no author (`createdBy` and `generatedBy` both null — every version a
 *   user or the author agent saves carries one). The new version is activated,
 *   together with the template-level built-in fields (`inputSchema`,
 *   `workspaceProvider`), only when the template is still active on the
 *   previous built-in version: an admin who moved it to their own version, or
 *   archived it, keeps that choice.
 * - **Built-in `inputSchema` changed** → moved forward, with or without a spec
 *   change, only while the template is active on its latest built-in version,
 *   runs no A/B experiment, and still stores a schema an earlier release
 *   shipped ({@link PREVIOUS_BUILTIN_INPUT_SCHEMAS}); any other value is an
 *   admin's edit and is kept.
 * - **Built-in first given an `inputSchema`** → a NULL stored schema is filled
 *   on the same terms, with or without a spec change, for the templates in
 *   {@link BUILTIN_TEMPLATES_PREVIOUSLY_WITHOUT_INPUT_SCHEMA} only.
 *
 * Safe under concurrent gateway boots: a version-number clash means another
 * replica appended the same spec first.
 */
/**
 * Put the authored code of a built-in version on record: the `WorkflowShellAudit` rows a canvas
 * save would write, with no author — the platform shipped it — and no team. Only rows the version
 * is missing are written, so a restart writes nothing and a deployment that predates the rows
 * gets them for the built-in version it is on. Without them, promoting or re-activating a
 * built-in version that runs a gate command or a container step would ask for the shell
 * authoring role as if nobody had ever vouched for it.
 */
async function auditBuiltinVersion(
  prisma: PrismaClient,
  templateVersionId: string,
  spec: unknown
): Promise<void> {
  const { authoredNodes } = collectAuthoredCode(spec as WorkflowSpec);
  const missing = await findUnauditedNodes(prisma, templateVersionId, authoredNodes);
  await recordShellAudit(prisma, templateVersionId, null, null, missing, []);
}

async function syncBuiltinTemplate(
  prisma: PrismaClient,
  tmpl: {
    name: string;
    description: string;
    spec: unknown;
    isDefault?: boolean;
    inputSchema?: unknown;
    workspaceProvider?: string;
    kind?: 'review' | 'automation';
  }
): Promise<void> {
  const spec = tmpl.spec as object;
  const templateFields = {
    ...(tmpl.kind ? { kind: tmpl.kind } : {}),
    ...(tmpl.inputSchema ? { inputSchema: tmpl.inputSchema as object } : {}),
    ...(tmpl.workspaceProvider ? { workspaceProvider: tmpl.workspaceProvider } : {}),
  };
  const existing = await prisma.workflowTemplate.findFirst({
    where: { name: tmpl.name, teamId: null },
  });

  if (existing && tmpl.kind && existing.kind == null) {
    await prisma.workflowTemplate.updateMany({
      data: { kind: tmpl.kind },
      where: { id: existing.id, kind: null, teamId: null },
    });
  }

  if (!existing) {
    const defaultTaken = tmpl.isDefault
      ? await prisma.workflowTemplate.findFirst({
          select: { id: true },
          where: { isDefault: true, teamId: null },
        })
      : null;
    try {
      const created = await prisma.workflowTemplate.create({
        data: {
          activeVersion: 1,
          description: tmpl.description,
          ...templateFields,
          isDefault: Boolean(tmpl.isDefault) && !defaultTaken,
          name: tmpl.name,
          origin: SWE_ORIGIN,
          status: 'ACTIVE',
          teamId: null,
          versions: { create: { spec, version: 1 } },
        },
      });
      const initial = await prisma.workflowTemplateVersion.findFirst({
        select: { id: true },
        where: { templateId: created.id, version: 1 },
      });
      if (initial) {
        await auditBuiltinVersion(prisma, initial.id, spec);
      }
    } catch (err) {
      if (!isUniqueViolation(err)) {
        throw err;
      }
    }
    return;
  }

  // A description still holding the exact text an earlier release shipped was
  // never edited, so it is brought up to date; an admin's edit is never
  // overwritten. Independent of the spec comparison below.
  if ((SUPERSEDED_TEMPLATE_DESCRIPTIONS[tmpl.name] ?? []).includes(existing.description)) {
    await prisma.workflowTemplate.update({
      data: { description: tmpl.description },
      where: { id: existing.id },
    });
  }

  const versions = await prisma.workflowTemplateVersion.findMany({
    orderBy: { version: 'asc' },
    select: { createdBy: true, generatedBy: true, id: true, spec: true, version: true },
    where: { templateId: existing.id },
  });
  const builtins = versions.filter((v) => v.createdBy == null && v.generatedBy == null);
  const latestBuiltin = builtins.at(-1);
  const onPreviousBuiltin =
    latestBuiltin !== undefined &&
    existing.activeVersion === latestBuiltin.version &&
    existing.status === 'ACTIVE';
  const experimentRunning = (existing.experimentSplit ?? 0) > 0;
  // A schema an earlier release shipped moves forward only on a template still
  // on its built-in version, and never mid-experiment: both arms of an A/B
  // experiment read the same template-level schema.
  const schemaMove =
    onPreviousBuiltin && !experimentRunning
      ? shippedInputSchemaUpdate(tmpl.name, existing.inputSchema, templateFields.inputSchema)
      : {};
  // A NULL that an earlier release seeded (not an admin's clear): see
  // BUILTIN_TEMPLATES_PREVIOUSLY_WITHOUT_INPUT_SCHEMA.
  const schemaFirstFill =
    onPreviousBuiltin &&
    !experimentRunning &&
    existing.inputSchema == null &&
    templateFields.inputSchema !== undefined &&
    BUILTIN_TEMPLATES_PREVIOUSLY_WITHOUT_INPUT_SCHEMA.has(tmpl.name);
  if (latestBuiltin && canonicalJson(latestBuiltin.spec) === canonicalJson(spec)) {
    await auditBuiltinVersion(prisma, latestBuiltin.id, spec);
    if (schemaFirstFill && templateFields.inputSchema) {
      // Conditional on the row still holding NULL on the version we read, so a schema an admin
      // saves concurrently is not overwritten.
      await prisma.workflowTemplate.updateMany({
        data: { inputSchema: templateFields.inputSchema },
        where: {
          activeVersion: latestBuiltin.version,
          id: existing.id,
          inputSchema: { equals: Prisma.AnyNull },
          status: 'ACTIVE',
          teamId: null,
        },
      });
    } else if ('inputSchema' in schemaMove) {
      // Conditional on the row still holding what we read, so an admin's
      // concurrent edit or activation is not overwritten.
      await prisma.workflowTemplate.updateMany({
        data: schemaMove,
        where: {
          activeVersion: latestBuiltin.version,
          id: existing.id,
          inputSchema: { equals: existing.inputSchema as object },
          status: 'ACTIVE',
          teamId: null,
        },
      });
    }
    return;
  }

  const next = (versions.at(-1)?.version ?? 0) + 1;
  try {
    const appended = await prisma.workflowTemplateVersion.create({
      data: { spec, templateId: existing.id, version: next },
    });
    await auditBuiltinVersion(prisma, appended.id, spec);
  } catch (err) {
    if (isUniqueViolation(err)) {
      return;
    }
    throw err;
  }

  if (onPreviousBuiltin && experimentRunning) {
    // A live A/B experiment compares versions by number. Moving its control arm to a
    // new version mid-experiment would split the control sample across two versions
    // (and leave a built-in experiment arm behind), so the new version is appended
    // for the admin to promote deliberately.
    console.warn(
      `[syncBuiltins] '${tmpl.name}' is running an A/B experiment (${existing.experimentSplit}% to ` +
        `v${existing.experimentVersion ?? '?'}); appended v${next} but left it on v${latestBuiltin.version}. ` +
        'Promote it when the experiment ends.'
    );
  } else if (onPreviousBuiltin) {
    // Template-level built-in fields are filled where the row has none. The
    // admin API can PATCH them, so a stored value is kept unless it is one an
    // earlier release shipped (the input schema only: nothing records earlier
    // workspace providers).
    const schemaFill =
      existing.inputSchema == null && templateFields.inputSchema
        ? { inputSchema: templateFields.inputSchema }
        : schemaMove;
    // Conditional on the row still pointing where we read it, so an admin's
    // concurrent activation is not overwritten.
    const advanced = await prisma.workflowTemplate.updateMany({
      data: {
        activeVersion: next,
        ...(existing.workspaceProvider == null && templateFields.workspaceProvider
          ? { workspaceProvider: templateFields.workspaceProvider }
          : {}),
      },
      where: { activeVersion: latestBuiltin.version, id: existing.id, teamId: null },
    });
    if (advanced.count > 0 && 'inputSchema' in schemaFill) {
      // A write of its own, conditional on the row still holding the schema we read (NULL, or
      // the earlier shipped one), so a schema an admin saves while sync runs is not overwritten.
      // The version still moves forward when it is: the two are independent.
      await prisma.workflowTemplate.updateMany({
        data: schemaFill,
        where: {
          activeVersion: next,
          id: existing.id,
          inputSchema:
            existing.inputSchema == null
              ? { equals: Prisma.AnyNull }
              : { equals: existing.inputSchema as object },
          teamId: null,
        },
      });
    }
  }
}

/**
 * Returns the names of the built-in skills this call created. Content changes
 * cut a new `SkillRevision` (a no-op sync cuts none), so an in-flight run that
 * pinned the previous revision keeps its text.
 */
async function syncSkills(prisma: PrismaClient): Promise<Set<string>> {
  const created = new Set<string>();
  for (const skillDef of BUILTIN_SKILLS) {
    const content = { description: skillDef.description, promptText: skillDef.promptText };
    const existingSkill = await prisma.skill.findFirst({
      where: { isBuiltIn: true, name: skillDef.name },
    });
    if (existingSkill) {
      // isActive is intentionally omitted — preserve any admin disable decision.
      const base = { isVerified: true, origin: SWE_ORIGIN };
      if (skillContentChanged(existingSkill, content)) {
        const next = nextRevision(existingSkill, content);
        try {
          await prisma.skill.update({ data: { ...base, ...next.data }, where: next.where });
        } catch (err) {
          // Another replica booting alongside this one cut the same revision
          // from the same shipped text first; its write is the one we wanted.
          if (!isRevisionConflict(err)) {
            throw err;
          }
        }
      } else {
        await prisma.skill.update({ data: base, where: { id: existingSkill.id } });
      }
    } else {
      await prisma.skill.create({
        data: {
          ...content,
          ...initialRevision(content),
          isActive: true,
          isBuiltIn: true,
          isVerified: true,
          name: skillDef.name,
          origin: SWE_ORIGIN,
        },
      });
      created.add(skillDef.name);
    }
    // Skill→agent attachment is via the Agent's skillRefs (synced in syncAgents).
  }
  return created;
}

/**
 * Give every skill without a revision row — a custom skill created before
 * revisions existed — the row for the revision it already names, from its live
 * content. Idempotent: a skill that has any revision is untouched.
 */
async function backfillSkillRevisions(prisma: PrismaClient): Promise<void> {
  const bare = await runUnscoped(
    "startup sync backfills revision rows for every tenant's skills",
    ['Skill'],
    () => prisma.skill.findMany({ where: { revisions: { none: {} } } })
  );
  if (bare.length === 0) {
    return;
  }
  await prisma.skillRevision.createMany({
    data: bare.map((s) => ({
      contentHash: skillContentHash(s),
      description: s.description,
      promptText: s.promptText,
      revision: s.currentRevision,
      skillId: s.id,
    })),
    skipDuplicates: true,
  });
}

/**
 * Seeds the subset of built-in scanner patterns belonging to `group`:
 *   - 'core' → patterns whose origin is null (cross-cutting categories)
 *   - 'swe'  → patterns tagged 'swe-starter' (CODE_SECURITY)
 * Provenance is derived from the pattern type via `scannerPatternOrigin`.
 */
const DEFAULT_AUTONOMY_POLICY = {
  description:
    'Default platform policy: internal reads/writes are autonomous; public or mass communication requires human approval.',
  name: 'Platform default',
  rules: {
    external_communication: { action: 'require_approval' },
    internal_read: { action: 'auto' },
    internal_write: { action: 'auto' },
    mass_communication: { action: 'require_approval', approverCount: 2 },
  },
};

async function syncAutonomyPolicies(prisma: PrismaClient): Promise<void> {
  const existing = await prisma.autonomyPolicy.findFirst({
    where: { isDefault: true, teamId: null, templateId: null },
  });
  if (existing) {
    await prisma.autonomyPolicy.update({
      data: {
        description: DEFAULT_AUTONOMY_POLICY.description,
        name: DEFAULT_AUTONOMY_POLICY.name,
        rules: DEFAULT_AUTONOMY_POLICY.rules as object,
      },
      where: { id: existing.id },
    });
  } else {
    await prisma.autonomyPolicy.create({
      data: {
        description: DEFAULT_AUTONOMY_POLICY.description,
        isDefault: true,
        name: DEFAULT_AUTONOMY_POLICY.name,
        rules: DEFAULT_AUTONOMY_POLICY.rules as object,
      },
    });
  }
}

async function syncScannerPatterns(prisma: PrismaClient, group: 'core' | 'swe'): Promise<void> {
  const wantOrigin = group === 'core' ? null : SWE_ORIGIN;
  for (const p of BUILTIN_SCANNER_PATTERNS) {
    const origin = scannerPatternOrigin(p.type);
    if (origin !== wantOrigin) {
      continue;
    }
    await prisma.scannerPattern.upsert({
      create: {
        flags: p.flags,
        isActive: true,
        isBuiltIn: true,
        label: p.label,
        origin,
        pattern: p.pattern,
        type: p.type,
      },
      // isActive intentionally omitted — preserve any admin disable decision.
      update: { flags: p.flags, origin, pattern: p.pattern, type: p.type },
      where: { label: p.label },
    });
  }
}
