'use client';

import { sameModelFamily } from '@auto-swe/shared/lib/modelFamily';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { KnowledgeBasePicker } from '@/components/knowledgeBases/KnowledgeBasePicker';
import { LaunchCardHeader, ReviewList } from '@/components/requests/LaunchSteps';
import { RunsUnderNote } from '@/components/requests/RunsUnderNote';
import { SampleTaskButton } from '@/components/requests/SampleTaskButton';
import { useStartScope } from '@/components/requests/StartScope';
import { Alert } from '@/components/ui/Alert';
import { Button, ButtonLink } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Combobox } from '@/components/ui/Combobox';
import { Icon } from '@/components/ui/Icon';
import { Input } from '@/components/ui/Input';
import { RadioGroup } from '@/components/ui/RadioGroup';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { useAgentRunAgents, useAgentRunLimits, useLaunchAgentRun } from '@/hooks/useAgentRuns';
import {
  type KnowledgeBaseRunOverrides,
  knowledgeBaseOverrideBody,
} from '@/hooks/useKnowledgeBases';
import { useRepositories } from '@/hooks/useRepositories';
import { useRetriedRun } from '@/hooks/useRuns';
import { useIsViewOnly } from '@/hooks/useViewOnlyRepos';
import {
  ADVERSARY_ROUND_CHOICES,
  AGENT_RUN_MAX_PROMPT_CHARS,
  type AgentRunAgentView,
  type AgentRunDeliver,
  type AgentRunFormErrors,
  type AgentRunFormValues,
  buildLaunchBody,
  DELIVER_OPTIONS,
  describeLaunchError,
  type IdempotencyState,
  idempotencyFor,
  type LaunchErrorView,
  MODEL_DEFAULT,
  NETWORK_ACCESS_HINT,
  NETWORK_ACCESS_OPTIONS,
  parseNetworkAccess,
  validateAgentRunForm,
} from '@/lib/agentRun';
import { connectionLabel } from '@/lib/connectionDisplay';
import { BUDGET_TIER_OPTIONS, budgetTierLabel } from '@/lib/govLabels';
import { groupedRepoOptions } from '@/lib/repoGroups';
import { launchBudgetReason, VIEW_ONLY_REASON } from '@/lib/repoLaunch';
import { requestHref } from '@/lib/requestDisplay';
import { AGENT_SAMPLE_PROMPT } from '@/lib/sampleTasks';

const LATEST = 'latest';

/** Whether `spec` is still offered; a model chosen for another repository may not be. */
function offered(spec: string | undefined, models: string[]): string | undefined {
  return spec && spec !== MODEL_DEFAULT && models.includes(spec) ? spec : undefined;
}

/**
 * The Models section: a worker card and an adversary card, each a picker whose first choice is
 * the agent's own default, and the number of adversary reviews. Shown only when there is
 * something to choose (an allowlist, or an agent that has an adversary).
 */
function ModelsSection({
  adversary,
  models,
  onChange,
  values,
}: {
  adversary: AgentRunAgentView['adversary'];
  models: string[];
  onChange: (patch: Partial<AgentRunFormValues>) => void;
  values: AgentRunFormValues;
}) {
  const modelOptions = [
    { label: 'Agent default', value: MODEL_DEFAULT },
    ...models.map((spec) => ({ label: spec, value: spec })),
  ];
  const defaultRounds = adversary?.rounds;
  // The models each side would run: the picked override, else the agent's default. Advisory, and
  // judged on the model names alone; the launch response repeats it with the catalog's families.
  const workerSpec =
    values.workerModel && values.workerModel !== MODEL_DEFAULT
      ? values.workerModel
      : adversary?.workerModel;
  const adversarySpec =
    values.adversaryModel && values.adversaryModel !== MODEL_DEFAULT
      ? values.adversaryModel
      : adversary?.model;
  const sameFamily =
    adversary && workerSpec && adversarySpec ? sameModelFamily(workerSpec, adversarySpec) : false;
  return (
    <fieldset className="m-0 min-w-0 space-y-3 border-0 p-0">
      <legend className="mb-2 text-sm font-medium text-paper-200">Models</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2 rounded-lg border border-accent-400/30 bg-accent-400/[0.06] p-3">
          <div className="text-xs font-semibold uppercase tracking-wide text-accent-400">
            Worker
          </div>
          <Select
            hint="Does the task."
            label="Worker model"
            onChange={(v) => onChange({ workerModel: v })}
            options={modelOptions}
            value={values.workerModel || MODEL_DEFAULT}
          />
        </div>
        <div className="space-y-2 rounded-lg border border-warning-400/30 bg-warning-400/[0.06] p-3">
          <div className="text-xs font-semibold uppercase tracking-wide text-warning-400">
            Adversary
          </div>
          <Select
            hint="Reviews the worker’s change on its own model."
            label="Adversary model"
            onChange={(v) => onChange({ adversaryModel: v })}
            options={modelOptions}
            value={values.adversaryModel || MODEL_DEFAULT}
          />
        </div>
      </div>
      {sameFamily && (
        <Alert variant="warning">
          The adversary and the worker are of the same model family, so the review is less
          independent. A model from a different family catches more of what the worker missed.
        </Alert>
      )}
      {defaultRounds !== undefined && (
        <Select
          hint={`The agent's default is ${defaultRounds}. A launch can lower it, not raise it or switch the adversary off.`}
          label="Adversary reviews"
          onChange={(v) => onChange({ adversaryRounds: Number(v) === defaultRounds ? '' : v })}
          options={ADVERSARY_ROUND_CHOICES.map((n) => ({
            disabled: n > defaultRounds,
            label: n === defaultRounds ? `${n} (default)` : String(n),
            value: String(n),
          }))}
          value={values.adversaryRounds || String(defaultRounds)}
        />
      )}
    </fieldset>
  );
}

const EMPTY: AgentRunFormValues = {
  agentKey: '',
  budgetTier: 'STANDARD',
  deliver: 'none',
  maxSteps: '',
  maxWallClockSeconds: '',
  networkAccess: 'team',
  pinnedVersion: null,
  prompt: '',
  repoId: '',
};

/**
 * A refused launch. One component for both places it shows (the details form and the
 * review screen, which is where the launch actually happens), so the next step the
 * error names, and the link to a run that already started, is never dropped.
 */
function LaunchErrorAlert({ view }: { view: LaunchErrorView }) {
  return (
    <Alert title={view.title}>
      <div>{view.message}</div>
      {view.hint && <div className="mt-1 opacity-80">{view.hint}</div>}
      {view.duplicate && (
        <Link
          className="mt-1 inline-block font-medium text-paper-100 underline decoration-paper-600 underline-offset-2 hover:decoration-current"
          href="/runs"
        >
          View runs
        </Link>
      )}
    </Alert>
  );
}

export function AgentRunForm({
  reviewBeforeLaunch = false,
  onLaunched,
}: {
  reviewBeforeLaunch?: boolean;
  onLaunched?: (requestId: string) => void;
} = {}) {
  const [reviewing, setReviewing] = useState(false);
  const [values, setValues] = useState<AgentRunFormValues>(EMPTY);
  const [attempted, setAttempted] = useState(false);
  const [referenceSelections, setReferenceSelections] = useState<
    Record<string, KnowledgeBaseRunOverrides>
  >({});
  const references = referenceSelections[values.repoId] ?? {};
  // One idempotency key per distinct submission; see `idempotencyFor`.
  const idempotency = useRef<IdempotencyState | null>(null);
  const submitting = useRef(false);

  const repos = useRepositories({ limit: 500 });
  const isViewOnly = useIsViewOnly();
  const scope = useStartScope();
  const repoId = values.repoId || null;
  const agents = useAgentRunAgents(repoId);
  const limits = useAgentRunLimits(repoId);
  const launch = useLaunchAgentRun();
  const launched = launch.data ?? null;
  const started = useRetriedRun(
    launched?.workRequestId ?? null,
    launched?.temporalWorkflowId ?? null
  );

  const gitRepos = (repos.data ?? []).filter((r) => r.type === 'git_repo');
  // A repository chosen (or linked) before its budget ran out is dropped, as the epic form does,
  // and the note says why. The server stays the authority.
  const [clearedRepo, setClearedRepo] = useState<string | null>(null);
  const overBudgetRepo = values.repoId
    ? gitRepos.find((r) => r.id === values.repoId && launchBudgetReason(r))
    : undefined;
  if (overBudgetRepo) {
    setClearedRepo(`${connectionLabel(overBudgetRepo)}: ${launchBudgetReason(overBudgetRepo)}`);
    setValues((v) => ({ ...v, repoId: '' }));
  }
  const agentList = agents.data ?? [];
  // A repository change can drop the chosen agent (an org's overrides differ).
  const agent = agentList.find((a) => a.key === values.agentKey);
  const effective: AgentRunFormValues = {
    ...values,
    agentKey: agent ? values.agentKey : '',
    pinnedVersion:
      agent &&
      values.pinnedVersion !== null &&
      agent.pinnableVersions.includes(values.pinnedVersion)
        ? values.pinnedVersion
        : null,
  };
  // Model choices only count while they are offered, and rounds only below the agent's default.
  const selectableModels = limits.data?.selectableModels ?? [];
  const adversaryDefault = agent?.adversary?.rounds;
  const adversaryRounds = Number(values.adversaryRounds);
  effective.workerModel = offered(values.workerModel, selectableModels);
  effective.adversaryModel = offered(values.adversaryModel, selectableModels);
  effective.adversaryRounds =
    adversaryDefault !== undefined && adversaryRounds >= 1 && adversaryRounds < adversaryDefault
      ? values.adversaryRounds
      : '';
  const showModels = selectableModels.length > 0 || Boolean(agent?.adversary);
  const errors: AgentRunFormErrors = validateAgentRunForm(effective, limits.data);
  const disabledByPlatform = limits.data !== undefined && !limits.data.enabled;
  // Limits are the ceilings the server checks the caps against: no launch until they have loaded.
  const canSubmit = !launch.isPending && limits.isSuccess && !disabledByPlatform;
  const promptChars = values.prompt.length;
  const promptCount = `${promptChars.toLocaleString('en-US')} / ${AGENT_RUN_MAX_PROMPT_CHARS.toLocaleString('en-US')}`;
  const promptOver = promptChars > AGENT_RUN_MAX_PROMPT_CHARS;

  const set = <K extends keyof AgentRunFormValues>(key: K, value: AgentRunFormValues[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    if (key === 'repoId') {
      setClearedRepo(null);
    }
    // A launch error is about the values it was sent with.
    if (launch.isError) {
      launch.reset();
    }
  };

  const patch = (next: Partial<AgentRunFormValues>) => {
    setValues((v) => ({ ...v, ...next }));
    if (launch.isError) {
      launch.reset();
    }
  };

  const submit = () => {
    setAttempted(true);
    // `isPending` lags a click by a render, so a double click needs its own guard: a
    // second mutate would replace the first's observer and could show "already started".
    if (Object.keys(errors).length > 0 || !canSubmit || submitting.current) {
      return;
    }
    submitting.current = true;
    const body = { ...buildLaunchBody(effective), ...knowledgeBaseOverrideBody(references) };
    idempotency.current = idempotencyFor(idempotency.current, body);
    launch.mutate(
      { body, idempotencyKey: idempotency.current.key },
      {
        // A launched run is done with its key: launching the same text again is a new run.
        onSettled: () => {
          submitting.current = false;
        },
        onSuccess: (result) => {
          onLaunched?.(result.workRequestId);
          idempotency.current = null;
        },
      }
    );
  };

  const show = (k: keyof AgentRunFormErrors) => (attempted ? errors[k] : undefined);

  if (launched) {
    return (
      <Card className="space-y-5">
        <Alert title="Agent run started." variant="success">
          The launch was accepted. The worker prepares a workspace before the agent begins. Follow
          progress from the request.
        </Alert>
        {launched.effective.adversary?.warning && (
          <Alert variant="warning">{launched.effective.adversary.warning}</Alert>
        )}
        <ReviewList
          items={[
            {
              label: 'Delivery',
              value: DELIVER_OPTIONS.find((o) => o.value === launched.effective.deliver)?.label,
            },
            ...(launched.effective.model
              ? [{ label: 'Worker model', value: launched.effective.model }]
              : []),
            ...(launched.effective.adversary
              ? [
                  {
                    label: 'Adversary',
                    value: `${launched.effective.adversary.model ?? 'Agent default'} · up to ${launched.effective.adversary.rounds} ${launched.effective.adversary.rounds === 1 ? 'review' : 'reviews'}`,
                  },
                ]
              : []),
            { label: 'Step limit', value: launched.effective.maxSteps },
            { label: 'Time limit', value: `${launched.effective.maxWallClockSeconds} seconds` },
          ]}
        />
        <div className="flex flex-wrap items-center gap-3 border-t border-ink-600 pt-4">
          <ButtonLink href={requestHref(launched.workRequestId)} variant="primary">
            View the request
            <Icon name="arrowRight" size={14} />
          </ButtonLink>
          {started.runId ? (
            <ButtonLink href={`/runs/${started.runId}`} variant="ghost">
              Diagnostics
            </ButtonLink>
          ) : started.timedOut ? (
            <div aria-live="polite" className="text-sm text-paper-500" role="status">
              The worker is taking longer to prepare the run. Still checking…{' '}
              <ButtonLink href="/runs" variant="ghost">
                All runs
              </ButtonLink>
            </div>
          ) : (
            <span aria-live="polite" className="text-sm text-paper-500" role="status">
              Waiting for the worker to prepare the run…
            </span>
          )}
          <Button
            className="ml-auto"
            onClick={() => {
              launch.reset();
              setAttempted(false);
              setValues((v) => ({ ...v, prompt: '' }));
            }}
            variant="secondary"
          >
            Run another
          </Button>
        </div>
      </Card>
    );
  }

  const selectedRepo = gitRepos.find((repo) => repo.id === values.repoId);
  if (reviewBeforeLaunch && reviewing) {
    const failure = launch.isError ? describeLaunchError(launch.error) : null;
    return (
      <Card className="space-y-5">
        <LaunchCardHeader
          description="Check what the agent will do, then launch it."
          stage="review"
          title="Review and launch"
        />
        <ReviewList
          items={[
            ...(references.add?.length || references.exclude?.length
              ? [
                  {
                    label: 'Knowledge bases',
                    value: `${references.add?.length ?? 0} additions, ${references.exclude?.length ?? 0} exclusions. Mandatory defaults remain enabled.`,
                  },
                ]
              : []),
            {
              label: 'Repository',
              value: selectedRepo ? connectionLabel(selectedRepo) : values.repoId,
            },
            {
              label: 'Agent',
              value: `${agent?.name ?? ''} ${effective.pinnedVersion !== null ? `· v${effective.pinnedVersion}` : '· latest'}`,
            },
            { label: 'Task', multiline: true, value: values.prompt },
            {
              label: 'Delivery',
              value: DELIVER_OPTIONS.find((option) => option.value === values.deliver)?.label,
            },
            { label: 'Budget', value: budgetTierLabel(values.budgetTier ?? 'STANDARD') },
            {
              label: 'Network access',
              value: NETWORK_ACCESS_OPTIONS.find(
                (option) => option.value === (values.networkAccess ?? 'team')
              )?.label,
            },
            ...(showModels
              ? [
                  { label: 'Worker', value: effective.workerModel ?? 'Agent default' },
                  ...(agent?.adversary || effective.adversaryModel
                    ? [
                        {
                          label: 'Adversary',
                          value: effective.adversaryModel ?? 'Agent default',
                        },
                      ]
                    : []),
                  ...(agent?.adversary
                    ? [
                        {
                          label: 'Reviews',
                          value: `Up to ${effective.adversaryRounds || agent.adversary.rounds}`,
                        },
                      ]
                    : []),
                ]
              : []),
            {
              label: 'Limits',
              value: `${values.maxSteps || limits.data?.maxSteps.ceiling || 'Platform default'} steps · ${
                values.maxWallClockSeconds ||
                limits.data?.maxWallClockSeconds.ceiling ||
                'Platform default'
              } seconds`,
            },
          ]}
        />
        <Alert variant="info">
          {values.deliver === 'none'
            ? 'The output stays in the temporary workspace. No branch or pull request is published.'
            : values.deliver === 'branch'
              ? 'A new branch may be pushed after checks pass.'
              : 'A new branch and draft pull request may be published after checks pass.'}{' '}
          No built-in step or template merges a pull request.
        </Alert>
        {agent?.adversary && (
          <Alert variant="info">
            Not approved after {effective.adversaryRounds || agent.adversary.rounds} reviews? The
            run still delivers, with the open findings in the PR body and on the run page.
          </Alert>
        )}
        {failure && <LaunchErrorAlert view={failure} />}
        <div className="flex flex-wrap justify-end gap-3 border-t border-ink-600 pt-4">
          <Button disabled={launch.isPending} onClick={() => setReviewing(false)} variant="ghost">
            Back to details
          </Button>
          <Button disabled={!canSubmit} onClick={submit} variant="primary">
            {launch.isPending ? 'Starting…' : 'Launch agent'}
          </Button>
        </div>
      </Card>
    );
  }

  const launchError = launch.isError ? describeLaunchError(launch.error) : null;
  const stepsCeiling = limits.data?.maxSteps.ceiling;
  const clockCeiling = limits.data?.maxWallClockSeconds.ceiling;

  return (
    <Card className="space-y-5">
      {reviewBeforeLaunch && (
        <LaunchCardHeader
          description="Pick a repository and an agent, then say what it should do."
          stage="details"
          title="Task details"
        />
      )}
      {reviewBeforeLaunch && (
        <SampleTaskButton
          blocked={values.prompt.trim() !== ''}
          caption="Fills in the prompt with a read-only request to explain a repository. You still choose the repository and agent."
          onFill={() => set('prompt', AGENT_SAMPLE_PROMPT)}
        />
      )}
      {disabledByPlatform && (
        <Alert title="Agent runs are turned off" variant="warning">
          An administrator has disabled agent runs
          {repoId ? ' for this repository’s team or the platform' : ''}.
        </Alert>
      )}
      {limits.isError && (
        <Alert
          action={
            <Button onClick={() => void limits.refetch()} size="sm">
              Retry
            </Button>
          }
          title="Could not load the run limits"
        >
          Launching is unavailable until the platform limits load.
        </Alert>
      )}
      {launchError && <LaunchErrorAlert view={launchError} />}
      {clearedRepo && !values.repoId && (
        <Alert title="Repository cleared" variant="warning">
          {clearedRepo}
        </Alert>
      )}

      <Combobox
        emptyMessage="No repositories match"
        error={show('repoId')}
        hint={repos.isError ? 'Could not load repositories' : 'Repositories your teams can reach'}
        label="Repository"
        onChange={(v) => set('repoId', v)}
        options={groupedRepoOptions(gitRepos, scope?.team ?? null, connectionLabel, (r) =>
          isViewOnly(r) ? VIEW_ONLY_REASON : null
        )}
        placeholder={repos.isLoading ? 'Loading…' : 'Choose a repository…'}
        required
        value={values.repoId}
      />
      <RunsUnderNote
        owner={gitRepos.find((r) => r.id === values.repoId)?.team}
        scope={scope?.team ?? null}
      />

      <Combobox
        disabled={!values.repoId}
        emptyMessage="No launchable agents"
        error={show('agentKey')}
        hint={
          agents.isError
            ? 'Could not load agents'
            : agent
              ? (agent.description ?? undefined)
              : values.repoId
                ? 'Library agents this repository can run'
                : 'Choose a repository first'
        }
        label="Agent"
        onChange={(v) => {
          setValues((s) => ({ ...s, adversaryRounds: '', agentKey: v, pinnedVersion: null }));
          if (launch.isError) {
            launch.reset();
          }
        }}
        options={agentList.map((a) => ({
          label: a.scope === 'ORGANIZATION' ? `${a.name} (organization)` : a.name,
          value: a.key,
        }))}
        placeholder={agents.isLoading && values.repoId ? 'Loading…' : 'Choose an agent…'}
        required
        value={effective.agentKey}
      />

      {agent && agent.pinnableVersions.length > 0 && (
        <Select
          hint={`Latest is v${agent.version}. Pinning freezes the run to one global version.`}
          label="Version"
          onChange={(v) => set('pinnedVersion', v === LATEST ? null : Number(v))}
          options={[
            { label: `Latest (v${agent.version})`, value: LATEST },
            ...agent.pinnableVersions.map((v) => ({ label: `v${v}`, value: String(v) })),
          ]}
          value={effective.pinnedVersion === null ? LATEST : String(effective.pinnedVersion)}
        />
      )}

      <Textarea
        error={
          promptOver
            ? `${promptCount}. Shorten the prompt to ${AGENT_RUN_MAX_PROMPT_CHARS.toLocaleString('en-US')} characters or fewer.`
            : show('prompt')
        }
        hint={promptCount}
        label="Prompt"
        onChange={(e) => set('prompt', e.target.value)}
        placeholder="What should the agent do?"
        required
        rows={8}
        value={values.prompt}
      />

      <RadioGroup<AgentRunDeliver>
        legend="What to do with the result"
        name="deliver"
        onChange={(v) => set('deliver', v)}
        options={DELIVER_OPTIONS}
        value={values.deliver}
      />
      {values.deliver !== 'none' && (
        <Alert variant="warning">
          The change is published only after the deterministic checks and the security gate pass.
          The pushed branch then runs the repository’s existing push-triggered CI, with its secrets,
          on code the agent wrote.
        </Alert>
      )}

      {showModels && (
        <ModelsSection
          adversary={agent?.adversary}
          models={selectableModels}
          onChange={patch}
          values={effective}
        />
      )}

      <Select
        hint="The run's token ceiling. Standard suits most tasks; a larger tier lets a long task spend more."
        label="Budget"
        onChange={(v) => set('budgetTier', BUDGET_TIER_OPTIONS.find((o) => o.value === v)?.value)}
        options={BUDGET_TIER_OPTIONS}
        value={values.budgetTier ?? 'STANDARD'}
      />

      <Select
        hint={NETWORK_ACCESS_HINT}
        label="Network access"
        onChange={(v) => set('networkAccess', parseNetworkAccess(v))}
        options={NETWORK_ACCESS_OPTIONS}
        value={values.networkAccess ?? 'team'}
      />

      <fieldset className="border-t border-ink-600 pt-5">
        <legend className="sr-only">Limits</legend>
        <div aria-hidden="true" className="mb-3 text-sm font-medium text-paper-200">
          Limits <span className="font-normal text-paper-500">· optional</span>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            error={show('maxSteps')}
            hint={
              stepsCeiling === undefined
                ? 'Optional. Can only lower the platform ceiling.'
                : `Optional. Platform ceiling: ${stepsCeiling}.`
            }
            inputMode="numeric"
            label="Max steps"
            onChange={(e) => set('maxSteps', e.target.value)}
            placeholder={stepsCeiling === undefined ? 'ceiling' : String(stepsCeiling)}
            value={values.maxSteps}
          />
          <Input
            error={show('maxWallClockSeconds')}
            hint={
              clockCeiling === undefined
                ? 'Optional, in seconds. Can only lower the platform ceiling.'
                : `Optional, in seconds. Platform ceiling: ${clockCeiling}.`
            }
            inputMode="numeric"
            label="Time limit (seconds)"
            onChange={(e) => set('maxWallClockSeconds', e.target.value)}
            placeholder={clockCeiling === undefined ? 'ceiling' : String(clockCeiling)}
            value={values.maxWallClockSeconds}
          />
        </div>
      </fieldset>

      <KnowledgeBasePicker
        key={values.repoId}
        onChange={(value) =>
          setReferenceSelections((current) => ({ ...current, [values.repoId]: value }))
        }
        repoId={values.repoId}
        value={references}
      />
      <div className="flex justify-end border-t border-ink-600 pt-4">
        <Button
          disabled={!canSubmit}
          onClick={
            reviewBeforeLaunch
              ? () => {
                  setAttempted(true);
                  if (!Object.keys(errors).length) {
                    setReviewing(true);
                  }
                }
              : submit
          }
          variant="primary"
        >
          {launch.isPending ? 'Starting…' : reviewBeforeLaunch ? 'Review agent run' : 'Run agent'}
          {!launch.isPending && <Icon name="arrowRight" size={14} />}
        </Button>
      </div>
    </Card>
  );
}
