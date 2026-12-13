'use client';

import { FALLBACK_RULES, KNOWN_RISK_CLASSES } from '@auto-swe/shared/lib/autonomyPolicy';
import { useEffect, useMemo, useState } from 'react';
import { PageHelp } from '@/components/help/PageHelp';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button, ButtonLink } from '@/components/ui/Button';
import { Card, CardHeader, CardTitle } from '@/components/ui/Card';
import { Combobox } from '@/components/ui/Combobox';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { DocLink } from '@/components/ui/DocLink';
import { EmptyState } from '@/components/ui/EmptyState';
import { HelpTip } from '@/components/ui/HelpTip';
import { Icon } from '@/components/ui/Icon';
import { IconButton } from '@/components/ui/IconButton';
import { Input } from '@/components/ui/Input';
import { SkeletonRows } from '@/components/ui/LoadingState';
import { Modal, ModalFooter } from '@/components/ui/Modal';
import { PageHeader } from '@/components/ui/PageHeader';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { Select } from '@/components/ui/Select';
import {
  type AutonomyPolicy,
  type AutonomyPolicyForm,
  useAutonomyPolicies,
  useCreateAutonomyPolicy,
  useDeleteAutonomyPolicy,
  useUpdateAutonomyPolicy,
} from '@/hooks/useAutonomyPolicies';
import { useTeams } from '@/hooks/useTeams';
import { useWorkflowTemplates } from '@/hooks/useTemplates';
import { riskClassLabel } from '@/lib/autonomyEvents';
import { errMsg } from '@/lib/errors';
import { HELP_LINKS } from '@/lib/helpLinks';
import { randomId } from '@/lib/randomId';

type RuleRow = {
  action: 'auto' | 'require_approval';
  approverCount: string;
  id: string;
  riskClass: string;
};

type Scope = 'global' | 'team' | 'template';

type PolicyForm = {
  description: string;
  name: string;
  rules: RuleRow[];
  scope: Scope;
  teamId: string;
  templateId: string;
};

/**
 * The platform's own fallback rules, so a new policy starts from what a run gets with no
 * policy at all. A class left out of a policy requires approval, so starting from a shorter
 * list silently gates it. Built per call, not at module load: each form needs its own row ids.
 */
function defaultRules(): RuleRow[] {
  return Object.entries(FALLBACK_RULES).map(([riskClass, rule]) => ({
    action: rule.action,
    approverCount: rule.action === 'require_approval' ? String(rule.approverCount ?? 1) : '',
    id: randomId(),
    riskClass,
  }));
}

function emptyForm(): PolicyForm {
  return {
    description: '',
    name: '',
    rules: defaultRules(),
    scope: 'global',
    teamId: '',
    templateId: '',
  };
}

function policyToForm(policy: AutonomyPolicy): PolicyForm {
  const entries = Object.entries(policy.rules).map(([riskClass, rule]) => ({
    action: rule.action,
    approverCount: rule.approverCount?.toString() ?? '',
    id: randomId(),
    riskClass,
  }));
  let scope: Scope = 'global';
  if (policy.templateId) {
    scope = 'template';
  } else if (policy.teamId) {
    scope = 'team';
  }
  return {
    description: policy.description ?? '',
    name: policy.name,
    rules: entries.length > 0 ? entries : defaultRules(),
    scope,
    teamId: policy.teamId ?? '',
    templateId: policy.templateId ?? '',
  };
}

function formToBody(form: PolicyForm): AutonomyPolicyForm {
  const rules: AutonomyPolicyForm['rules'] = {};
  for (const r of form.rules) {
    if (!r.riskClass.trim()) {
      continue;
    }
    const value: { action: 'auto' | 'require_approval'; approverCount?: number } = {
      action: r.action,
    };
    if (r.action === 'require_approval' && r.approverCount.trim() !== '') {
      value.approverCount = Number(r.approverCount);
    }
    rules[r.riskClass.trim()] = value;
  }
  const body: AutonomyPolicyForm = { name: form.name.trim(), rules };
  if (form.description.trim()) {
    body.description = form.description.trim();
  }
  if (form.scope === 'global') {
    body.isDefault = true;
    body.teamId = null;
    body.templateId = null;
  } else if (form.scope === 'team') {
    body.isDefault = true;
    body.teamId = form.teamId || null;
    body.templateId = null;
  } else {
    body.isDefault = false;
    body.teamId = null;
    body.templateId = form.templateId || null;
  }
  return body;
}

/** The risk classes still free to pick: the known set minus those other rules use, plus `current`. */
function riskClassOptions(rules: RuleRow[], current: string) {
  const used = new Set(rules.map((r) => r.riskClass).filter((c) => c && c !== current));
  const options: { label: string; value: string }[] = KNOWN_RISK_CLASSES.filter(
    (c) => !used.has(c.key)
  ).map((c) => ({
    label: c.label,
    value: c.key,
  }));
  if (current && !options.some((o) => o.value === current)) {
    options.push({ label: riskClassLabel(current), value: current });
  }
  return options;
}

/** Risk classes whose messages leave the team: Auto on one removes the approval a person gave. */
const EXTERNAL_FACING = ['external_communication', 'mass_communication'];

/** The external-facing classes a form sets to Auto. */
function autoExternalClasses(form: PolicyForm): string[] {
  return form.rules
    .filter((r) => r.action === 'auto' && EXTERNAL_FACING.includes(r.riskClass.trim()))
    .map((r) => riskClassLabel(r.riskClass.trim()));
}

/** An approver count the server will accept: a whole number of at least 1, or blank for 1. */
function approverCountError(rule: RuleRow): string | undefined {
  if (rule.action !== 'require_approval' || rule.approverCount.trim() === '') {
    return undefined;
  }
  const n = Number(rule.approverCount);
  return Number.isInteger(n) && n >= 1 ? undefined : 'Whole number, at least 1';
}

function scopeLabel(policy: AutonomyPolicy): string {
  if (policy.template) {
    return `Template: ${policy.template.name}`;
  }
  if (policy.team) {
    return `Team default: ${policy.team.name}`;
  }
  return 'Global default';
}

// ── Policy Modal ─────────────────────────────────────────────────────────────

function PolicyModal({
  editing,
  onClose,
  open,
}: {
  editing: AutonomyPolicy | null;
  onClose: () => void;
  open: boolean;
}) {
  const { data: teams } = useTeams();
  const { data: templates } = useWorkflowTemplates();
  const create = useCreateAutonomyPolicy();
  const update = useUpdateAutonomyPolicy();
  const [form, setForm] = useState<PolicyForm>(emptyForm());
  const [error, setError] = useState<string | null>(null);
  const [confirmAuto, setConfirmAuto] = useState(false);

  // Every time the modal opens it starts from the policy being edited, or a blank form: a
  // cancelled draft must not come back on the next "New policy".
  useEffect(() => {
    if (open) {
      setForm(editing ? policyToForm(editing) : emptyForm());
      setError(null);
      setConfirmAuto(false);
    }
  }, [editing, open]);

  const title = editing ? 'Edit autonomy policy' : 'New autonomy policy';
  const autoExternal = autoExternalClasses(form);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!form.name.trim()) {
      setError('Name is required.');
      return;
    }

    const riskClasses = new Set<string>();
    for (const r of form.rules) {
      if (!r.riskClass.trim()) {
        continue;
      }
      if (riskClasses.has(r.riskClass.trim())) {
        setError(`Duplicate risk class: ${riskClassLabel(r.riskClass.trim())}`);
        return;
      }
      riskClasses.add(r.riskClass.trim());
    }

    if (form.scope === 'team' && !form.teamId) {
      setError('Select a team for a team default.');
      return;
    }
    if (form.scope === 'template' && !form.templateId) {
      setError('Select a template for a template override.');
      return;
    }

    if (form.rules.some((r) => approverCountError(r))) {
      setError('Approvers must be a whole number of at least 1.');
      return;
    }

    // Letting runs message people outside the team without approval is a trust-boundary change:
    // it is confirmed at the point of saving, not left to a banner far up the page.
    if (autoExternal.length > 0) {
      setConfirmAuto(true);
      return;
    }
    await save();
  }

  async function save() {
    setError(null);
    try {
      const body = formToBody(form);
      if (editing) {
        await update.mutateAsync({ id: editing.id, ...body });
      } else {
        await create.mutateAsync(body);
      }
      onClose();
      setForm(emptyForm());
    } catch (err) {
      setError(errMsg(err, `Failed to ${editing ? 'update' : 'create'} policy`));
    }
  }

  function setRuleField(index: number, patch: Partial<RuleRow>) {
    setForm((f) => ({
      ...f,
      rules: f.rules.map((r, i) => (i === index ? { ...r, ...patch } : r)),
    }));
  }

  const unusedClasses = riskClassOptions(form.rules, '');

  function addRule() {
    setForm((f) => ({
      ...f,
      rules: [
        ...f.rules,
        {
          action: 'require_approval',
          approverCount: '1',
          id: randomId(),
          riskClass: riskClassOptions(f.rules, '')[0]?.value ?? '',
        },
      ],
    }));
  }

  function removeRule(index: number) {
    setForm((f) => ({ ...f, rules: f.rules.filter((_, i) => i !== index) }));
  }

  return (
    <Modal onClose={onClose} open={open} size="lg" title={title}>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <Input
          label="Name"
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          placeholder="e.g. Strict external comms"
          required
          value={form.name}
        />
        <Input
          label="Description"
          onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
          placeholder="What this policy controls"
          value={form.description}
        />
        <Select
          label="Scope"
          onChange={(v) =>
            setForm((f) => ({
              ...f,
              scope: v as Scope,
              teamId: '',
              templateId: '',
            }))
          }
          options={[
            { label: 'Global default', value: 'global' },
            { label: 'Team default', value: 'team' },
            { label: 'Template override', value: 'template' },
          ]}
          value={form.scope}
        />
        {form.scope === 'team' && (
          <Combobox
            label="Team"
            onChange={(v) => setForm((f) => ({ ...f, teamId: v }))}
            options={(teams ?? []).map((t) => ({ label: t.name, value: t.id }))}
            placeholder="Select a team"
            value={form.teamId}
          />
        )}
        {form.scope === 'template' && (
          <Combobox
            label="Template"
            onChange={(v) => setForm((f) => ({ ...f, templateId: v }))}
            options={(templates ?? []).map((t) => ({ label: t.name, value: t.id }))}
            placeholder="Select a template"
            value={form.templateId}
          />
        )}
        <Card variant="inset">
          <CardHeader>
            <div className="flex items-center gap-1.5">
              <CardTitle>Risk-class rules</CardTitle>
              <HelpTip term="riskClass" />
            </div>
          </CardHeader>
          <div className="space-y-3">
            {form.rules.map((r, i) => (
              <div
                className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_150px_90px_40px]"
                key={r.id}
              >
                <Select
                  aria-label={`Risk class, rule ${i + 1}`}
                  id={`rule-${r.id}-risk-class`}
                  label={i === 0 ? 'Risk class' : undefined}
                  onChange={(v) => setRuleField(i, { riskClass: v })}
                  options={riskClassOptions(form.rules, r.riskClass)}
                  placeholder="Choose a risk class"
                  value={r.riskClass}
                />
                <Select
                  aria-label={i === 0 ? undefined : `Action, rule ${i + 1}`}
                  id={`rule-${r.id}-action`}
                  label={i === 0 ? 'Action' : undefined}
                  onChange={(v) =>
                    setRuleField(
                      i,
                      v === 'auto'
                        ? // Auto carries no approver count; a stale one would read as if it applied.
                          { action: 'auto', approverCount: '' }
                        : {
                            action: 'require_approval',
                            approverCount: r.approverCount || '1',
                          }
                    )
                  }
                  options={[
                    { label: 'Auto', value: 'auto' },
                    { label: 'Require approval', value: 'require_approval' },
                  ]}
                  value={r.action}
                />
                {r.action === 'require_approval' ? (
                  <Input
                    aria-label={i === 0 ? undefined : `Approvers, rule ${i + 1}`}
                    error={approverCountError(r)}
                    id={`rule-${r.id}-approvers`}
                    label={i === 0 ? 'Approvers' : undefined}
                    min="1"
                    onChange={(e) => setRuleField(i, { approverCount: e.target.value })}
                    placeholder="1"
                    step="1"
                    type="number"
                    value={r.approverCount}
                  />
                ) : (
                  // Approvers only apply when approval is required; keep the grid column.
                  <div aria-hidden="true" />
                )}
                <IconButton
                  aria-label={`Remove rule ${i + 1}`}
                  onClick={() => removeRule(i)}
                  size="md"
                >
                  <Icon name="close" size={14} />
                </IconButton>
              </div>
            ))}
            <Button
              disabled={unusedClasses.length === 0}
              onClick={addRule}
              size="sm"
              type="button"
              variant="secondary"
            >
              <Icon name="plus" size={14} />
              Add risk class
            </Button>
            <p className="text-xs text-paper-500">
              A risk class with no rule here requires approval.
            </p>
            <RiskClassGuide />
          </div>
        </Card>
        {autoExternal.length > 0 && (
          <Alert
            title="This removes the approval step for messages leaving the team"
            variant="warning"
          >
            {autoExternal.join(' and ')} {autoExternal.length === 1 ? 'is' : 'are'} set to Auto, so{' '}
            {form.scope === 'global'
              ? 'every run that no team or template policy covers'
              : form.scope === 'team'
                ? 'runs of this team that no template policy covers'
                : 'runs of this template'}{' '}
            can send messages outside the team without a person approving them.
          </Alert>
        )}
        {error && <Alert>{error}</Alert>}
        <ModalFooter
          isPending={create.isPending || update.isPending}
          onCancel={onClose}
          pendingLabel={editing ? 'Saving…' : 'Creating…'}
          submitLabel={editing ? 'Save changes' : 'Create policy'}
        />
      </form>
      <ConfirmModal
        confirmLabel="Save with Auto"
        dangerous
        message={`This lets runs send messages outside the team without approval (${autoExternal.join(', ')}). A human-gate node in a workflow still waits for a person, but the policy will not.`}
        onClose={() => setConfirmAuto(false)}
        onConfirm={() => save()}
        open={confirmAuto}
        title="Allow messages without approval?"
      />
    </Modal>
  );
}

/** What each known risk class means, from the same list the editor offers. */
function RiskClassList() {
  return (
    <dl className="space-y-1.5 text-sm">
      {KNOWN_RISK_CLASSES.map((c) => (
        <div key={c.key}>
          <dt className="inline font-medium text-paper-200">{c.label}: </dt>
          <dd className="inline text-paper-400">{c.description}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The same list as a disclosure, beside the field it explains in the policy editor. */
function RiskClassGuide() {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer select-none text-paper-200">
        What the risk classes mean
      </summary>
      <div className="mt-2">
        <RiskClassList />
      </div>
    </details>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function AutonomyPoliciesPage() {
  const { data: policies, isLoading, isError, isFetching, refetch, error } = useAutonomyPolicies();
  const deletePolicy = useDeleteAutonomyPolicy();
  const [deleteTarget, setDeleteTarget] = useState<AutonomyPolicy | null>(null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<AutonomyPolicy | null>(null);

  const sorted = useMemo(
    () => [...(policies ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [policies]
  );
  // Most specific first: that is the order a run resolves them in, and policies are not merged.
  const groups = useMemo(() => {
    const kind = (p: AutonomyPolicy): 'template' | 'team' | 'global' =>
      p.templateId ? 'template' : p.teamId ? 'team' : 'global';
    const defs = [
      {
        hint: 'Wins for runs of that template. Beats a team or global policy.',
        kind: 'template',
        title: 'Template overrides',
      },
      {
        hint: 'Wins for that team’s runs the template overrides do not cover.',
        kind: 'team',
        title: 'Team defaults',
      },
      {
        hint: 'Covers every run that no team or template policy matches.',
        kind: 'global',
        title: 'Global defaults',
      },
    ] as const;
    return defs
      .map((d) => {
        const items = sorted.filter((p) => kind(p) === d.kind);
        // Two global policies, or two for the same team or template, are ambiguous: flag them.
        const scopeKeys = items.map((p) => p.templateId ?? p.teamId ?? 'global');
        const dupes = new Set(scopeKeys.filter((k, i) => scopeKeys.indexOf(k) !== i));
        return { ...d, dupes, items };
      })
      .filter((g) => g.items.length > 0);
  }, [sorted]);

  function startEdit(policy: AutonomyPolicy) {
    setEditing(policy);
    setOpen(true);
  }

  function startCreate() {
    setEditing(null);
    setOpen(true);
  }

  return (
    <div className="space-y-6">
      <PageHeader
        actions={
          <>
            <ButtonLink href="/admin/policies/decisions" variant="secondary">
              Review decisions
            </ButtonLink>
            <Button onClick={startCreate} variant="primary">
              <Icon name="plus" size={14} />
              New policy
            </Button>
          </>
        }
        learnMore={{ ...HELP_LINKS.autonomyPolicies, label: 'About autonomy policies' }}
        subtitle="Which risk classes an agent may act on automatically and which need human approval — globally, per team, or per workflow template."
        title="Autonomy policies"
      />

      <Alert
        action={
          <DocLink
            anchor={HELP_LINKS.autonomyPolicyDecisionLog.anchor}
            label="Review the decision log"
            slug={HELP_LINKS.autonomyPolicyDecisionLog.slug}
          />
        }
        announce={false}
        title="Auto means no policy approval"
        variant="warning"
      >
        Setting External communication or Mass communication to Auto lets a run send messages
        outside the team, or to many people, with no policy approval (a human-gate node in the
        workflow still waits for a person). A policy applies only to the runs its scope matches, and
        a global policy covers every run that no team or template policy matches.
      </Alert>

      <PageHelp>
        <div className="space-y-3 text-paper-300">
          <p>
            An autonomy policy <HelpTip term="autonomyPolicy" /> sets, for each risk class{' '}
            <HelpTip term="riskClass" />, whether a run may act on its own or must wait for
            approval.
          </p>
          <p>
            When policies exist at several scopes, the most specific one applies: template override,
            then team default, then global default. Policies are not merged. With no policy at all,
            built-in rules apply: internal reads and writes run automatically, external
            communication needs approval, and mass communication needs 2 approvers. A risk class
            with no rule, such as external write, requires approval, so the system fails closed.
          </p>
          <h3 className="font-semibold text-paper-100">What the risk classes mean</h3>
          <RiskClassList />
        </div>
      </PageHelp>

      <QueryBoundary
        error={error}
        isError={isError}
        isFetching={isFetching}
        isLoading={isLoading}
        label="policies"
        loading={
          <Card>
            <SkeletonRows label="policies" rows={3} />
          </Card>
        }
        onRetry={() => void refetch()}
      >
        {sorted.length === 0 ? (
          <EmptyState
            action={
              <Button onClick={startCreate} size="sm" variant="primary">
                <Icon name="plus" size={14} />
                New policy
              </Button>
            }
            bordered
            hint="With no policy, built-in rules apply: internal reads and writes run automatically; external and mass communication need approval."
            icon="gavel"
            title="No autonomy policies yet"
          />
        ) : (
          <div className="space-y-6">
            {groups.map((g) => (
              <section aria-label={g.title} key={g.kind}>
                <h2 className="text-sm font-semibold text-paper-100">{g.title}</h2>
                <p className="mt-0.5 mb-3 text-xs text-paper-500">{g.hint}</p>
                <ul className="space-y-3">
                  {g.items.map((p) => {
                    const rules = Object.entries(p.rules);
                    const duplicate = g.dupes.has(p.templateId ?? p.teamId ?? 'global');
                    return (
                      <li key={p.id}>
                        <Card className="p-4 sm:p-5">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-base font-semibold text-paper-50">{p.name}</h2>
                                <Badge
                                  tone={p.template ? 'accent2' : p.team ? 'info' : 'neutral'}
                                  variant="outline"
                                >
                                  {scopeLabel(p)}
                                </Badge>
                                {duplicate && (
                                  <Badge tone="warning" variant="outline">
                                    Another policy has the same scope
                                  </Badge>
                                )}
                              </div>
                              {p.description && (
                                <p className="text-sm text-paper-400">{p.description}</p>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <Button onClick={() => startEdit(p)} size="sm" variant="secondary">
                                Edit
                              </Button>
                              <ActionMenu
                                items={[
                                  {
                                    disabled: deletePolicy.isPending,
                                    icon: 'trash',
                                    id: 'delete',
                                    label: 'Delete policy',
                                    onAction: () => setDeleteTarget(p),
                                    tone: 'danger',
                                  },
                                ]}
                                label={`More actions for ${p.name}`}
                              />
                            </div>
                          </div>
                          {rules.length > 0 ? (
                            <ul aria-label="Rules" className="mt-3 flex flex-wrap gap-2">
                              {rules.map(([riskClass, rule]) => (
                                <li
                                  className="inline-flex items-center gap-2 rounded-md border border-ink-500 bg-ink-900/50 py-1 pr-1.5 pl-2.5 text-xs"
                                  key={riskClass}
                                >
                                  <span className="text-paper-200">
                                    {riskClassLabel(riskClass)}
                                  </span>
                                  {rule.action === 'auto' ? (
                                    <Badge
                                      tone={
                                        EXTERNAL_FACING.includes(riskClass) ? 'warning' : 'neutral'
                                      }
                                    >
                                      Automatic
                                    </Badge>
                                  ) : (
                                    <Badge tone="warning">
                                      {(rule.approverCount ?? 1) === 1
                                        ? '1 approver'
                                        : `${rule.approverCount} approvers`}
                                    </Badge>
                                  )}
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="mt-3 text-xs text-paper-500">
                              No rules — every risk class requires approval.
                            </p>
                          )}
                          <p className="mt-3 text-xs text-paper-500">
                            Updated <RelativeTime value={p.updatedAt} />
                          </p>
                        </Card>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </QueryBoundary>

      <PolicyModal
        editing={editing}
        onClose={() => {
          setOpen(false);
          setEditing(null);
        }}
        open={open}
      />

      <ConfirmModal
        confirmLabel="Delete"
        dangerous
        message={
          deleteTarget
            ? `Delete the "${deleteTarget.name}" autonomy policy? Runs it covered fall back to the next broader policy (team, then global), or to the built-in rules if there is none. This cannot be undone.`
            : ''
        }
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (deleteTarget) {
            await deletePolicy.mutateAsync(deleteTarget.id);
          }
        }}
        open={deleteTarget !== null}
        title="Delete autonomy policy?"
      />
    </div>
  );
}
