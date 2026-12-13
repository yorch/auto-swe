'use client';

import { Suspense, useState } from 'react';
import { cleanAgentPayload } from '@/components/agents/AgentEditorFields';
import {
  AGENT_KEY_PATTERN,
  type AgentFormCopy,
  AgentFormFields,
  type AgentFormValue,
} from '@/components/agents/AgentFormFields';
import { AgentHistoryModal } from '@/components/agents/AgentHistoryModal';
import { AgentScopeFields } from '@/components/agents/AgentScopeFields';
import { broaderFallbacks } from '@/components/agents/agentFallback';
import { BulkModelModal } from '@/components/agents/BulkModelModal';
import { ModelSaveWarnings } from '@/components/agents/ModelSaveWarnings';
import { ProfileNotes } from '@/components/agents/ProfileNotes';
import { SetupBanner } from '@/components/setup/SetupReadiness';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Checkbox } from '@/components/ui/Checkbox';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { DataTable, type DataTableColumn } from '@/components/ui/DataTable';
import { EmptyState } from '@/components/ui/EmptyState';
import { HelpTip } from '@/components/ui/HelpTip';
import { Icon } from '@/components/ui/Icon';
import { Modal, ModalFooter } from '@/components/ui/Modal';
import { PageHeader } from '@/components/ui/PageHeader';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { Select } from '@/components/ui/Select';
import { SearchInput, Toolbar } from '@/components/ui/Toolbar';
import { useOrganizationDirectory } from '@/hooks/useAdmin';
import {
  type AgentRow,
  type AgentSaveWarnings,
  type AgentScope,
  type AgentSkillRef,
  type CreateAgentBody,
  type SkillRefInput,
  useAgentLibrary,
  useCreateAgent,
  useDeleteAgent,
  useUpdateAgent,
} from '@/hooks/useAgentLibrary';
import { usePlatformAdmin } from '@/hooks/useCan';
import { useDebouncedUrlSearch } from '@/hooks/useDebouncedUrlSearch';
import { useHarnessProfiles } from '@/hooks/useHarnessProfiles';
import { useMcpConnections } from '@/hooks/useMcpConnections';
import { useAdminCredentials } from '@/hooks/useModelConfig';
import { useReadiness } from '@/hooks/useReadiness';
import { useSkills } from '@/hooks/useSkills';
import { useSlackChannels } from '@/hooks/useSlackChannels';
import { useTeams } from '@/hooks/useTeams';
import { useWorkflowTemplates } from '@/hooks/useTemplates';
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { useUrlFilters } from '@/hooks/useUrlFilters';
import {
  missingCredentialProvider,
  modelLabel,
  SCOPE_ORDER,
  scopeLabel,
  toolKeysLabel,
} from '@/lib/agentDisplay';
import { buildAgentUpdate, normaliseAdversaryCreate } from '@/lib/agentEditPatch';
import { describeAgentSaveError } from '@/lib/agentSaveError';
import { errMsg } from '@/lib/errors';
import { HELP_LINKS } from '@/lib/helpLinks';
import { navLabel } from '@/lib/navigation';
import { originLabel } from '@/lib/originLabel';
import { scanWarningLead } from '@/lib/scanWarnings';

const EMPTY_CREATE: CreateAgentBody = {
  channelId: undefined,
  description: '',
  inheritsModelFrom: '',
  key: '',
  modelSpec: '',
  name: '',
  orgId: undefined,
  scope: 'GLOBAL',
  skillRefs: [],
  systemPrompt: '',
  toolKeys: null,
};

const SKILLS_HINT = 'Ordered list of skills injected into the system prompt';

const CREATE_COPY: AgentFormCopy = {
  credential: { hint: 'Use a specific provider credential instead of the system default' },
  description: {
    hint: 'Short summary shown in the agent table',
    placeholder: 'Reviews pull-request diffs for correctness',
  },
  inheritsModelFrom: { hint: 'The agent whose model this one uses', placeholder: 'reviewer' },
  key: { placeholder: 'codeReviewer' },
  mcpConnection: {
    hint: "The agent can call this server's tools when it runs. The 'mcp' tool is ticked for you if the tool list is custom.",
  },
  modelSpec: {
    hint: "<provider>/<model>. Required — or choose Inherit to use another agent's model.",
    placeholder: 'anthropic/claude-opus-5-5',
  },
  name: { placeholder: 'Code Reviewer' },
  skills: { hint: SKILLS_HINT },
  systemPrompt: {
    hint: 'System prompt / persona. Leave blank to use the role default.',
    placeholder: 'You are a...',
  },
};

const EDIT_COPY: AgentFormCopy = {
  mcpConnection: {
    hint: "The agent can call this server's tools. The 'mcp' tool is ticked for you if the tool list is custom.",
  },
  modelSpec: {
    hint: "<provider>/<model>. Required — or choose Inherit to use another agent's model.",
  },
  skills: { hint: SKILLS_HINT },
  systemPrompt: { hint: 'A change here resets verification and triggers a content scan.' },
};

// ── Page ──────────────────────────────────────────────────────────────────────

/**
 * The gateway refuses a bulk model change naming more than this many agents in one request, so the
 * page must never offer one. Changing more agents at once is a matter of narrowing the list first.
 */
const BULK_MODEL_LIMIT = 200;

const SCOPE_NOUN: Record<AgentScope, string> = {
  CHANNEL: 'Slack channel',
  GLOBAL: 'deployment',
  ORGANIZATION: 'organization',
  TEAM: 'team',
  WORKFLOW_TEMPLATE: 'workflow template',
};
const scopeNoun = (scope: AgentScope) => SCOPE_NOUN[scope];

/** The target a scoped row is pinned to, named where the page can resolve it. */
function scopeTarget(
  a: AgentRow,
  names: {
    teams: Map<string, string>;
    templates: Map<string, string>;
    channels: Map<string, string>;
    orgs: Map<string, string>;
  }
): string | null {
  if (a.teamId) {
    return names.teams.get(a.teamId) ?? 'A team';
  }
  if (a.workflowTemplateId) {
    return names.templates.get(a.workflowTemplateId) ?? 'A workflow';
  }
  if (a.channelId) {
    return names.channels.get(a.channelId) ?? 'A channel';
  }
  if (a.orgId) {
    return names.orgs.get(a.orgId) ?? 'An organization';
  }
  return null;
}

/** What a save leaves to read: the saved agent is live; the scanner and catalog only advise. */
interface SavedNotice {
  title: string;
  scanWarnings: string[];
  catalogWarnings: string[];
  credentialWarnings: string[];
  /** The adversary runs on the same model family as the agent it checks. */
  pairingWarnings: string[];
  /** Harness agents that inherit the newly saved model and cannot run on it. */
  runtimeWarnings: string[];
  /** Plugins left out of a new team override because the team has not enabled them. */
  profileNotes: string[];
  /** Plugins a create inherited from the platform agent of the same key. */
  profileCarried: string[];
}

const ATTENTION_FILTERS = ['deactivated', 'noCredential', 'unverified'] as const;
type AttentionFilter = (typeof ATTENTION_FILTERS)[number];
const ATTENTION_LABEL: Record<AttentionFilter, string> = {
  deactivated: 'Deactivated only',
  noCredential: 'No credential only',
  unverified: 'Unverified only',
};

export default function AgentLibraryPage() {
  return (
    <Suspense>
      <AgentLibraryContent />
    </Suspense>
  );
}

function AgentLibraryContent() {
  // Every scope: filtering to GLOBAL hid organization, team, channel and
  // template overrides from the only page that manages them.
  const {
    data: agents,
    error: loadError,
    isError,
    isFetching,
    refetch,
    isLoading,
  } = useAgentLibrary();
  const { data: teams } = useTeams();
  const { data: templates } = useWorkflowTemplates();
  const { data: orgs } = useOrganizationDirectory();
  // Filters live in the address bar, so a filtered list can be shared and survives a reload.
  const { params, update } = useUrlFilters();
  const scopeFilter: '' | AgentScope = SCOPE_ORDER.find((sc) => sc === params.get('scope')) ?? '';
  const setScopeFilter = (next: '' | AgentScope) => update({ scope: next || null });
  const attentionFilter: '' | AttentionFilter =
    ATTENTION_FILTERS.find((f) => f === params.get('attention')) ?? '';
  const setAttentionFilter = (next: '' | AttentionFilter) => update({ attention: next || null });
  const [textFilter, setTextFilter] = useDebouncedUrlSearch(params.get('q') ?? '', (value) =>
    update({ q: value || null })
  );
  const { data: mcpConnections } = useMcpConnections();
  const { data: skills } = useSkills();
  const { data: credentials } = useAdminCredentials();
  // Readiness already knows which providers lack a credential, so one request covers every row.
  const isAdmin = usePlatformAdmin();
  const { data: readiness } = useReadiness(isAdmin);
  const { data: harnessProfiles } = useHarnessProfiles(isAdmin);
  const { data: slackChannels } = useSlackChannels();
  const createAgent = useCreateAgent();
  const updateAgent = useUpdateAgent();
  const deleteAgent = useDeleteAgent();

  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<CreateAgentBody>(EMPTY_CREATE);
  // What the form held when it opened, so a prefilled override is not "dirty" until it is edited.
  const [createBaseline, setCreateBaseline] = useState<CreateAgentBody>(EMPTY_CREATE);
  // An override of a platform agent keeps that agent's key.
  const [createKeyLocked, setCreateKeyLocked] = useState(false);
  // Bumped per opening so the form's own state (model mode, remembered bindings) starts fresh.
  const [createSession, setCreateSession] = useState(0);
  const [editing, setEditing] = useState<AgentRow | null>(null);
  // The row as loaded, so a save sends only what changed.
  const [editingOriginal, setEditingOriginal] = useState<AgentRow | null>(null);
  const [deleting, setDeleting] = useState<AgentRow | null>(null);
  const [history, setHistory] = useState<AgentRow | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkModelOpen, setBulkModelOpen] = useState(false);
  // Bumped per opening so the dialog starts from a clean slate: its previous plan, or the result
  // of a batch already applied, must not greet the next selection.
  const [bulkModelSession, setBulkModelSession] = useState(0);
  // Set after a save the scanner or catalog commented on: the agent exists, and the dialog stays
  // open only so the findings are read rather than vanishing with the form.
  const [saved, setSaved] = useState<SavedNotice | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  // A row action that failed after the fact, where there is no form to hold the message.
  const [actionError, setActionError] = useState<string | null>(null);
  // A dismiss of a dirty form asks first; 'create' or 'edit' names the form being discarded.
  const [discardTarget, setDiscardTarget] = useState<'create' | 'edit' | null>(null);

  function finishSave(title: string, res: AgentSaveWarnings & { runtimeWarnings?: string[] }) {
    const scanWarnings = res.scanWarnings ?? [];
    const catalogWarnings = res.catalogWarnings ?? [];
    const credentialWarnings = res.credentialWarnings ?? [];
    const runtimeWarnings = res.runtimeWarnings ?? [];
    const pairingWarnings = res.pairingWarnings ?? [];
    const profileNotes = res.profileNotes ?? [];
    const profileCarried = res.profileCarried ?? [];
    setSaved(
      scanWarnings.length > 0 ||
        catalogWarnings.length > 0 ||
        credentialWarnings.length > 0 ||
        pairingWarnings.length > 0 ||
        runtimeWarnings.length > 0 ||
        profileNotes.length > 0 ||
        profileCarried.length > 0
        ? {
            catalogWarnings,
            credentialWarnings,
            pairingWarnings,
            profileCarried,
            profileNotes,
            runtimeWarnings,
            scanWarnings,
            title,
          }
        : null
    );
  }

  async function submitCreate() {
    setCreateError(null);
    try {
      const res = await createAgent.mutateAsync(
        cleanAgentPayload(
          normaliseAdversaryCreate({
            ...createForm,
            harnessProfiles: createProfiles,
          })
        ) as CreateAgentBody
      );
      finishSave('Agent created', res);
      closeCreate();
    } catch (e) {
      setCreateError(describeAgentSaveError(e, 'Create failed'));
    }
  }

  async function submitEdit() {
    if (!(editing && editingOriginal)) {
      return;
    }
    setEditError(null);
    if (!editing.name.trim()) {
      setEditError('Name is required');
      return;
    }
    const body = buildAgentUpdate(editingOriginal, editing);
    if (Object.keys(body).length === 0) {
      closeEdit();
      return;
    }
    try {
      const res = await updateAgent.mutateAsync({ body, id: editing.id });
      finishSave('New version saved', res);
      closeEdit();
    } catch (e) {
      setEditError(describeAgentSaveError(e, 'Update failed'));
    }
  }

  // An explicit plugin list is always sent. Until the person edits it, it starts as the platform
  // agent of the same key's list (what the server used to inherit silently), limited to plugins
  // that are enabled, so what the form shows is what gets bound.
  const enabledPlugins = new Set(
    (harnessProfiles ?? []).filter((p) => p.status === 'OK').map((p) => p.name)
  );
  const createProfiles =
    createForm.harnessProfiles ??
    (createForm.scope === 'GLOBAL'
      ? []
      : (
          (agents ?? []).find((a) => a.scope === 'GLOBAL' && a.key === createForm.key)
            ?.harnessProfiles ?? []
        ).filter((n) => enabledPlugins.has(n)));

  const createDirty = JSON.stringify(createForm) !== JSON.stringify(createBaseline);
  const editDirty =
    editing !== null &&
    editingOriginal !== null &&
    Object.keys(buildAgentUpdate(editingOriginal, editing)).length > 0;
  useUnsavedChangesGuard((createOpen && createDirty) || editDirty);

  function requestCloseCreate() {
    if (createDirty && !createAgent.isPending) {
      setDiscardTarget('create');
      return;
    }
    closeCreate();
  }

  function closeCreate() {
    setCreateOpen(false);
    setCreateForm(EMPTY_CREATE);
    setCreateBaseline(EMPTY_CREATE);
    setCreateKeyLocked(false);
    setCreateError(null);
  }

  function requestCloseEdit() {
    if (editDirty && !updateAgent.isPending) {
      setDiscardTarget('edit');
      return;
    }
    closeEdit();
  }

  /** The new version the reactivation cut (it has its own id), or null when it failed. */
  async function reactivate(a: AgentRow): Promise<AgentRow | null> {
    setActionError(null);
    try {
      const res = await updateAgent.mutateAsync({ body: { isActive: true }, id: a.id });
      return res.data;
    } catch (e) {
      // A reactivation that fails is otherwise invisible: the list simply stays as
      // it was, and the operator has no way to tell that anything was attempted.
      setActionError(errMsg(e, 'Reactivate failed'));
      return null;
    }
  }

  function openEdit(a: AgentRow) {
    setEditError(null);
    setEditing({ ...a });
    setEditingOriginal(a);
  }

  function closeEdit() {
    setEditing(null);
    setEditingOriginal(null);
    setEditError(null);
  }

  const names = {
    channels: new Map((slackChannels ?? []).map((c) => [c.id, c.name ?? c.slackChannelId])),
    orgs: new Map((orgs ?? []).map((o) => [o.id, o.name])),
    teams: new Map((teams ?? []).map((t) => [t.id, t.name])),
    templates: new Map((templates ?? []).map((t) => [t.id, t.name])),
  };
  const mcpNames = new Map((mcpConnections ?? []).map((c) => [c.id, c.name ?? 'Unnamed server']));
  const credentialNames = new Map(
    (credentials ?? []).map((c) => [c.id, `${c.provider} ···${c.lastFour}`])
  );
  const query = textFilter.trim().toLowerCase();
  // Sorted by key so an agent and its narrower-scope overrides sit together.
  // Each key's overrides sit directly under its GLOBAL row, and keys are ordered by that row's
  // display name, since the name is what the first column shows.
  const keyNames = new Map<string, string>();
  for (const a of agents ?? []) {
    if (a.scope === 'GLOBAL' || !keyNames.has(a.key)) {
      keyNames.set(a.key, a.name);
    }
  }
  const globalNames = new Map<string, string>();
  for (const a of agents ?? []) {
    if (a.scope === 'GLOBAL') {
      globalNames.set(a.key, a.name);
    }
  }
  const visibleAgents = (agents ?? [])
    .filter((a) => !scopeFilter || a.scope === scopeFilter)
    .filter((a) => {
      switch (attentionFilter) {
        case 'deactivated':
          return !a.isActive;
        case 'unverified':
          return !a.isVerified;
        case 'noCredential':
          return Boolean(missingCredentialProvider(a, agents ?? [], readiness?.providers ?? []));
        default:
          return true;
      }
    })
    .filter(
      (a) =>
        !query ||
        `${a.key} ${a.name} ${a.description ?? ''} ${a.modelSpec ?? ''} ${a.inheritsModelFrom ?? ''}`
          .toLowerCase()
          .includes(query)
    )
    .sort(
      (a, b) =>
        (keyNames.get(a.key) ?? a.name).localeCompare(keyNames.get(b.key) ?? b.name) ||
        a.key.localeCompare(b.key) ||
        SCOPE_ORDER.indexOf(a.scope) - SCOPE_ORDER.indexOf(b.scope)
    );
  const filtering = Boolean(scopeFilter || query || attentionFilter);
  const clearFilters = () => {
    setTextFilter('');
    update({ attention: null, q: null, scope: null });
  };
  const visibleIds = new Set(visibleAgents.map((agent) => agent.id));
  const selectedVisibleIds = new Set([...selectedIds].filter((id) => visibleIds.has(id)));
  const selectedAgents = visibleAgents.filter((agent) => selectedVisibleIds.has(agent.id));
  const allVisibleSelected =
    visibleAgents.length > 0 && selectedVisibleIds.size === visibleAgents.length;
  // Agents a sub-role can borrow a model from: those with a model of their own.
  const parentAgents = (agents ?? [])
    .filter((a) => a.scope === 'GLOBAL' && a.isActive && a.modelSpec)
    .map((a) => ({ key: a.key, modelSpec: a.modelSpec, name: a.name }));
  const createScopeIncomplete =
    (createForm.scope === 'ORGANIZATION' && !createForm.orgId) ||
    (createForm.scope === 'TEAM' && !createForm.teamId) ||
    (createForm.scope === 'CHANNEL' && !createForm.channelId) ||
    (createForm.scope === 'WORKFLOW_TEMPLATE' && !createForm.workflowTemplateId);

  // The scope target a new agent still needs, named for the hint beside the disabled button.
  const createScopeTargetMissing = createScopeIncomplete ? scopeNoun(createForm.scope) : null;
  const createKeyNote =
    createForm.scope !== 'GLOBAL' &&
    createForm.key &&
    !createKeyLocked &&
    !(agents ?? []).some((a) => a.scope === 'GLOBAL' && a.key === createForm.key)
      ? 'No platform agent has this key — this creates a standalone agent.'
      : undefined;

  function setEditSkillRefs(refs: SkillRefInput[]) {
    if (!editing) {
      return;
    }
    const asAgentRefs: AgentSkillRef[] = refs.map((r, i) => ({
      id: `${r.skillId}-${i}`,
      skill: { id: r.skillId, name: skills?.find((s) => s.id === r.skillId)?.name ?? r.skillId },
      skillId: r.skillId,
      sortOrder: r.sortOrder,
    }));
    setEditing({ ...editing, skillRefs: asAgentRefs });
  }

  function patchEditing(patch: Partial<AgentFormValue>) {
    if (!editing) {
      return;
    }
    const { skillRefs, ...rest } = patch;
    if (skillRefs !== undefined) {
      setEditSkillRefs(skillRefs ?? []);
      return;
    }
    setEditing({ ...editing, ...rest });
  }

  const openCreate = () => {
    setCreateError(null);
    setCreateSession((session) => session + 1);
    setCreateOpen(true);
  };

  /** A new narrower-scope agent that starts as a copy of a platform-wide one, key included. */
  const openOverride = (a: AgentRow) => {
    const scope: AgentScope =
      (teams ?? []).length > 0
        ? 'TEAM'
        : (orgs ?? []).length > 0
          ? 'ORGANIZATION'
          : (slackChannels ?? []).length > 0
            ? 'CHANNEL'
            : (templates ?? []).length > 0
              ? 'WORKFLOW_TEMPLATE'
              : 'TEAM';
    const form: CreateAgentBody = {
      ...EMPTY_CREATE,
      credentialId: a.credentialId,
      description: a.description ?? '',
      harnessProfiles: a.harnessProfiles,
      inheritsModelFrom: a.inheritsModelFrom ?? '',
      key: a.key,
      mcpConnectionId: a.mcpConnectionId,
      modelSpec: a.modelSpec ?? '',
      name: a.name,
      reasoning: a.reasoning,
      runtime: a.runtime,
      scope,
      skillRefs: a.skillRefs.map((r) => ({ skillId: r.skillId, sortOrder: r.sortOrder })),
      systemPrompt: a.systemPrompt ?? '',
      toolKeys: a.toolKeys,
    };
    setCreateError(null);
    setCreateForm(form);
    setCreateBaseline(form);
    setCreateKeyLocked(true);
    setCreateSession((session) => session + 1);
    setCreateOpen(true);
  };

  const rowActions = (a: AgentRow) => (
    <>
      <Button
        aria-label={`Edit ${a.key}`}
        onClick={() => openEdit(a)}
        size="sm"
        variant="secondary"
      >
        Edit
      </Button>
      <ActionMenu
        items={[
          {
            icon: 'clock',
            id: 'history',
            label: 'Version history',
            onAction: () => setHistory(a),
          },
          ...(a.scope === 'GLOBAL'
            ? [
                {
                  icon: 'plus' as const,
                  id: 'override',
                  label: 'Create override…',
                  onAction: () => openOverride(a),
                },
              ]
            : []),
          ...(!a.isActive
            ? [
                {
                  icon: 'play' as const,
                  id: 'reactivate',
                  label: 'Reactivate',
                  onAction: async () => {
                    await reactivate(a);
                  },
                },
              ]
            : [
                {
                  icon: 'pause' as const,
                  id: 'deactivate',
                  label: 'Deactivate',
                  onAction: () => setDeleting(a),
                  tone: 'danger' as const,
                },
              ]),
        ]}
        label={`More actions for ${a.key}`}
      />
    </>
  );

  const agentColumns: DataTableColumn<AgentRow>[] = [
    // Only an admin can send a bulk change, so only an admin gets the selection column.
    ...(isAdmin
      ? [
          {
            cell: (a: AgentRow) => (
              <Checkbox
                aria-label={`Select ${a.key}`}
                checked={selectedVisibleIds.has(a.id)}
                label=""
                onChange={(event) =>
                  setSelectedIds((current) => {
                    const next = new Set([...current].filter((id) => visibleIds.has(id)));
                    if (event.target.checked) {
                      next.add(a.id);
                    } else {
                      next.delete(a.id);
                    }
                    return next;
                  })
                }
              />
            ),
            header: (
              <Checkbox
                aria-label="Select all visible agents"
                checked={allVisibleSelected}
                label=""
                onChange={(event) => {
                  setSelectedIds((current) => {
                    const next = new Set([...current].filter((id) => visibleIds.has(id)));
                    if (event.target.checked) {
                      for (const id of visibleIds) {
                        next.add(id);
                      }
                    } else {
                      for (const id of visibleIds) {
                        next.delete(id);
                      }
                    }
                    return next;
                  });
                }}
              />
            ),
            id: 'select',
            label: 'Select',
            width: 'sm:w-10',
          },
        ]
      : []),
    {
      cell: (a) => (
        <span className="flex min-w-0 items-baseline gap-2">
          {a.scope !== 'GLOBAL' && globalNames.has(a.key) && (
            <span aria-hidden className="text-paper-600">
              ↳
            </span>
          )}
          <span className="truncate">{a.name}</span>
          <span className="truncate font-mono text-xs font-normal text-paper-500">{a.key}</span>
        </span>
      ),
      header: 'Agent',
      id: 'agent',
      primary: true,
      secondary: (a) =>
        a.scope !== 'GLOBAL' && globalNames.has(a.key) ? (
          `Override of ${globalNames.get(a.key)}`
        ) : a.description ? (
          <span className="line-clamp-1" title={a.description}>
            {a.description}
          </span>
        ) : null,
      width: 'sm:max-w-[22rem]',
    },
    {
      cell: (a) => (
        <>
          {a.modelSpec ? (
            <span className="font-mono text-xs break-all text-paper-300">{a.modelSpec}</span>
          ) : a.inheritsModelFrom ? (
            <span className="text-xs text-paper-400">
              Inherits <span className="font-mono text-paper-300">{a.inheritsModelFrom}</span>
            </span>
          ) : (
            <span className="text-xs text-paper-500">{modelLabel(a)}</span>
          )}
          <div className="mt-1 flex flex-wrap gap-1 max-sm:justify-end">
            {a.credentialId ? (
              <Badge title="Pinned to a specific provider credential" tone="neutral">
                {credentialNames.get(a.credentialId) ?? 'Pinned credential'}
              </Badge>
            ) : null}
          </div>
        </>
      ),
      header: 'Model',
      id: 'model',
    },
    {
      cell: (a) => {
        const target = scopeTarget(a, names);
        return (
          <>
            <Badge tone={a.scope === 'GLOBAL' ? 'neutral' : 'info'}>{scopeLabel(a.scope)}</Badge>
            {target && <div className="mt-1 truncate text-xs text-paper-400">{target}</div>}
          </>
        );
      },
      header: 'Scope',
      id: 'scope',
    },
    {
      cell: (a) => {
        const tools = toolKeysLabel(a.toolKeys);
        return (
          <span className="text-xs">
            <span className="block text-paper-300">
              {a.skillRefs.length > 0
                ? `${a.skillRefs.length} ${a.skillRefs.length === 1 ? 'skill' : 'skills'}`
                : 'No skills'}
            </span>
            <span className="mt-0.5 block truncate text-paper-500 sm:max-w-48" title={tools}>
              {a.toolKeys && a.toolKeys.length > 0
                ? `${a.toolKeys.length} ${a.toolKeys.length === 1 ? 'tool' : 'tools'}`
                : tools}
            </span>
          </span>
        );
      },
      header: 'Skills and tools',
      id: 'skills-tools',
    },
    {
      cell: (a) => (
        <div
          className="flex flex-nowrap items-center gap-1 whitespace-nowrap max-sm:justify-end"
          title={originLabel(a.origin)}
        >
          <Badge className="tabular-nums" tone="neutral" variant="outline">
            v{a.version}
          </Badge>
          <Badge title={originLabel(a.origin)} tone={a.isVerified ? 'success' : 'warning'}>
            {a.isVerified ? 'Verified' : 'Unverified'}
          </Badge>
          {!a.isActive && (
            <Badge title="This agent is not in service" tone="muted">
              Deactivated
            </Badge>
          )}
          <span className="sr-only">Origin: {originLabel(a.origin)}</span>
        </div>
      ),
      header: 'Version',
      id: 'version',
    },
  ];

  const scopeCounts = new Map<AgentScope, number>();
  for (const a of agents ?? []) {
    scopeCounts.set(a.scope, (scopeCounts.get(a.scope) ?? 0) + 1);
  }

  return (
    <div className="space-y-6">
      <PageHeader
        actions={
          <Button onClick={openCreate} variant="primary">
            <Icon name="plus" size={14} />
            New agent
          </Button>
        }
        help={
          <p>
            Saving an edit creates a new version; runs already in progress keep the version they
            started with, and History lets you compare or restore any version.
          </p>
        }
        learnMore={{ ...HELP_LINKS.agentLibrary, label: 'About the agent library' }}
        subtitle="Agents pair a model with a prompt, skills and tools. Workflow steps call them by key."
        title={navLabel('/agents')}
      />
      <SetupBanner items={['credentials']} />

      <Card className="p-4 sm:p-6">
        {actionError && (
          <Alert className="mb-3" variant="error">
            {actionError}
          </Alert>
        )}
        {/* The agent is saved; the scanner and catalog only advise, so this is a banner, not a gate. */}
        {saved && (
          <div className="mb-3 space-y-2">
            <p className="text-sm font-medium text-paper-100">{saved.title}, with notes:</p>
            {saved.scanWarnings.length > 0 && (
              <Alert variant="warning">
                {scanWarningLead(saved.scanWarnings)}
                <ul className="mt-1 list-disc pl-5">
                  {saved.scanWarnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Alert>
            )}
            <ProfileNotes carried={saved.profileCarried} notes={saved.profileNotes} />
            <ModelSaveWarnings
              catalogWarnings={saved.catalogWarnings}
              credentialWarnings={saved.credentialWarnings}
              pairingWarnings={saved.pairingWarnings}
              runtimeWarnings={saved.runtimeWarnings}
            />
            <Button onClick={() => setSaved(null)} size="sm" variant="ghost">
              Dismiss
            </Button>
          </div>
        )}
        <Toolbar
          end={
            agents && agents.length > 0 ? (
              <span className="text-xs text-paper-500 tabular-nums">
                {filtering
                  ? `${visibleAgents.length} of ${agents.length} agents`
                  : `${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}`}
              </span>
            ) : null
          }
        >
          <SearchInput
            label="Search agents"
            onChange={setTextFilter}
            placeholder="Search agents…"
            value={textFilter}
          />
          <Select
            aria-label="Filter by scope"
            className="h-8 w-full text-sm sm:w-44"
            onChange={(v) => setScopeFilter(v as '' | AgentScope)}
            options={[
              { label: 'All scopes', value: '' },
              ...SCOPE_ORDER.map((sc) => ({
                label: scopeCounts.has(sc)
                  ? `${scopeLabel(sc)} (${scopeCounts.get(sc)})`
                  : scopeLabel(sc),
                value: sc,
              })),
            ]}
            value={scopeFilter}
          />
          <HelpTip term="scopeCascade" />
          <Select
            aria-label="Filter by what needs attention"
            className="h-8 w-full text-sm sm:w-48"
            onChange={(v) => setAttentionFilter(v as '' | AttentionFilter)}
            options={[
              { label: 'Any status', value: '' },
              ...ATTENTION_FILTERS.map((f) => ({ label: ATTENTION_LABEL[f], value: f })),
            ]}
            value={attentionFilter}
          />
          {filtering && (
            <Button onClick={clearFilters} size="sm" variant="ghost">
              Clear filters
            </Button>
          )}
        </Toolbar>
        {selectedVisibleIds.size > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            <span className="mr-auto text-paper-400">{selectedVisibleIds.size} selected</span>
            {selectedVisibleIds.size > BULK_MODEL_LIMIT && (
              <span className="text-warning-400">
                At most {BULK_MODEL_LIMIT} can be changed at once — narrow the list with the
                filters.
              </span>
            )}
            {isAdmin && (
              <Button
                disabled={selectedVisibleIds.size > BULK_MODEL_LIMIT}
                onClick={() => {
                  setBulkModelSession((session) => session + 1);
                  setBulkModelOpen(true);
                }}
                size="sm"
                variant="secondary"
              >
                Change model
              </Button>
            )}
            <Button onClick={() => setSelectedIds(new Set())} size="sm" variant="ghost">
              Clear selection
            </Button>
          </div>
        )}
        <QueryBoundary
          error={loadError}
          isError={isError}
          isFetching={isFetching}
          isLoading={isLoading}
          label="agents"
          onRetry={() => void refetch()}
          rows={8}
        >
          {visibleAgents.length === 0 ? (
            filtering ? (
              <EmptyState
                action={
                  <Button onClick={clearFilters} size="sm">
                    Clear filters
                  </Button>
                }
                hint="Try a different search or scope."
                icon="search"
                title="No agents match these filters"
              />
            ) : (
              <EmptyState
                action={
                  <Button onClick={openCreate} size="sm" variant="primary">
                    New agent
                  </Button>
                }
                hint="An agent pairs a model with a prompt, skills and tools. Workflow steps call agents by key."
                icon="agents"
                title="No agents yet"
              />
            )
          ) : (
            <DataTable
              actions={rowActions}
              columns={agentColumns}
              getRowId={(a) => a.id}
              revealActions={false}
              rows={visibleAgents}
            />
          )}
        </QueryBoundary>
      </Card>

      {isAdmin && (
        <BulkModelModal
          agents={selectedAgents}
          key={bulkModelSession}
          onClose={() => {
            setBulkModelOpen(false);
            setSelectedIds(new Set());
          }}
          open={bulkModelOpen}
        />
      )}

      {/* ── Create ── */}
      <Modal
        dismissible={!createAgent.isPending}
        onClose={requestCloseCreate}
        open={createOpen}
        size="lg"
        title="New agent"
      >
        <AgentFormFields
          copy={CREATE_COPY}
          credentials={credentials ?? []}
          harnessProfiles={isAdmin ? (harnessProfiles ?? []) : undefined}
          key={createSession}
          keyLocked={createKeyLocked}
          keyNote={createKeyNote}
          mcpConnections={mcpConnections ?? []}
          mode="create"
          onChange={(patch) => setCreateForm({ ...createForm, ...patch })}
          parentAgents={parentAgents}
          scopeFields={
            <AgentScopeFields
              channels={(slackChannels ?? []).map((c) => ({
                id: c.id,
                name: c.name ?? c.slackChannelId,
              }))}
              excludeGlobal={createKeyLocked}
              form={createForm}
              onChange={setCreateForm}
              orgs={orgs ?? []}
              teams={teams ?? []}
              templates={templates ?? []}
            />
          }
          showAdversary={isAdmin}
          showRuntime
          skillEditorLabel="Skills"
          skillEmptyHint="No skills available."
          skills={skills ?? []}
          toolKeysInheritHint="Agent inherits all available tools"
          value={{ ...createForm, harnessProfiles: createProfiles }}
        />
        {createError && <Alert variant="error">{createError}</Alert>}
        <ModalFooter
          disabled={
            !createForm.key ||
            !AGENT_KEY_PATTERN.test(createForm.key) ||
            !createForm.name.trim() ||
            createScopeIncomplete
          }
          isPending={createAgent.isPending}
          onCancel={requestCloseCreate}
          onSubmit={submitCreate}
          pendingLabel="Creating…"
          submitLabel="Create agent"
        >
          {(!createForm.key || !createForm.name.trim()) && (
            <span className="text-xs text-paper-500">Key and name are required.</span>
          )}
          {createScopeTargetMissing && (
            <span className="text-xs text-paper-500">
              Pick the {createScopeTargetMissing} this agent applies to.
            </span>
          )}
        </ModalFooter>
      </Modal>

      {/* ── Edit ── */}
      <Modal
        dismissible={!updateAgent.isPending}
        onClose={requestCloseEdit}
        open={editing !== null}
        size="lg"
        subtitle={
          editing
            ? `${editing.key} · ${scopeLabel(editing.scope)}${
                scopeTarget(editing, names) ? `: ${scopeTarget(editing, names)}` : ''
              } · v${editing.version} → v${editing.version + 1}`
            : ''
        }
        title="Edit agent"
      >
        {editing ? (
          <>
            {!editing.isActive && (
              <Alert
                action={
                  <Button
                    disabled={updateAgent.isPending}
                    onClick={async () => {
                      // Reactivating cuts a new version with its own id; later saves must target it.
                      const next = await reactivate(editing);
                      if (next) {
                        setEditing({ ...next });
                        setEditingOriginal(next);
                      }
                    }}
                    size="sm"
                  >
                    Reactivate
                  </Button>
                }
                variant="warning"
              >
                This agent is deactivated. Reactivate it to change it.
              </Alert>
            )}
            <AgentFormFields
              copy={EDIT_COPY}
              credentials={credentials ?? []}
              disabled={!editing.isActive}
              harnessProfiles={isAdmin ? (harnessProfiles ?? []) : undefined}
              mcpConnections={mcpConnections ?? []}
              mode="edit"
              onChange={patchEditing}
              parentAgents={parentAgents}
              showAdversary={isAdmin}
              showRuntime
              skillEditorLabel="Skills"
              skillEmptyHint="No skills available."
              skills={skills ?? []}
              toolKeysInheritHint="Agent inherits all available tools"
              value={{
                ...editing,
                skillRefs: (editing.skillRefs ?? []).map((r) => ({
                  skillId: r.skillId,
                  sortOrder: r.sortOrder,
                })),
              }}
            />
            {editError && <Alert variant="error">{editError}</Alert>}
            <ModalFooter
              disabled={!editing.isActive}
              isPending={updateAgent.isPending}
              onCancel={requestCloseEdit}
              onSubmit={submitEdit}
              pendingLabel="Saving…"
              submitLabel="Save new version"
            />
          </>
        ) : null}
      </Modal>

      <ConfirmModal
        confirmLabel="Discard changes"
        dangerous
        message="You have unsaved changes to this agent. Closing the form discards them."
        onClose={() => setDiscardTarget(null)}
        onConfirm={() => {
          if (discardTarget === 'create') {
            closeCreate();
          } else {
            closeEdit();
          }
          setDiscardTarget(null);
        }}
        open={discardTarget !== null}
        title="Discard unsaved changes?"
      />

      {history && (
        <AgentHistoryModal
          agent={history}
          credentialNames={credentialNames}
          mcpNames={mcpNames}
          onClose={() => setHistory(null)}
          scopeTarget={scopeTarget(history, names)}
        />
      )}

      <ConfirmModal
        confirmLabel="Deactivate"
        confirmText={deleting?.scope === 'GLOBAL' ? deleting.key : undefined}
        dangerous
        message={
          deleting ? (
            deleting.scope === 'GLOBAL' ? (
              <div className="space-y-2">
                <p>
                  Deactivate all versions of <strong>{deleting.key}</strong>? Nothing sits behind
                  the global version, so runs that need <code>{deleting.key}</code> will fail.
                </p>
                <p>
                  If this agent is required, the worker will also refuse to start until it is active
                  again.
                </p>
              </div>
            ) : (
              (() => {
                const fallbacks = broaderFallbacks(deleting, agents ?? []);
                return fallbacks.length > 0
                  ? `Deactivate all versions of '${deleting.key}' for this ${scopeNoun(deleting.scope)}? Runs there fall back to the ${scopeNoun(fallbacks[0] as AgentScope)} version of this agent.`
                  : `Deactivate all versions of '${deleting.key}' for this ${scopeNoun(deleting.scope)}? No broader version exists, so runs there that need this agent will fail.`;
              })()
            )
          ) : (
            ''
          )
        }
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (deleting) {
            await deleteAgent.mutateAsync({
              force: deleting.scope === 'GLOBAL',
              id: deleting.id,
            });
            setDeleting(null);
          }
        }}
        open={deleting !== null}
        pendingLabel="Deactivating…"
        title="Deactivate agent"
      />
    </div>
  );
}
