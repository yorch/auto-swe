'use client';

import type { ImplementerRuntimeKind, ReasoningLevel } from '@auto-swe/shared/types/api';
import { type ReactNode, useRef, useState } from 'react';
import { ModelSpecPicker } from '@/components/modelConfig/ModelSpecPicker';
import { Checkbox } from '@/components/ui/Checkbox';
import { Combobox } from '@/components/ui/Combobox';
import { FieldWrapper } from '@/components/ui/FieldWrapper';
import { Input } from '@/components/ui/Input';
import { RadioGroup } from '@/components/ui/RadioGroup';
import { Textarea } from '@/components/ui/Textarea';
import type { SkillRefInput } from '@/hooks/useAgentLibrary';
import type { McpConnectionRow } from '@/hooks/useMcpConnections';
import type { ProviderCredentialRow } from '@/hooks/useModelConfig';
import type { SkillOption } from '@/hooks/useSkills';
import { SkillRefEditor, ToolKeysEditor } from './AgentEditorFields';
import { PluginListEditor, type PluginOption } from './PluginListEditor';

/** The editable fields of an Agent, shared by the create and edit forms. */
export interface AgentFormValue {
  key?: string;
  name: string;
  description?: string | null;
  modelSpec?: string | null;
  inheritsModelFrom?: string | null;
  systemPrompt?: string | null;
  toolKeys?: string[] | null;
  skillRefs?: SkillRefInput[] | null;
  mcpConnectionId?: string | null;
  credentialId?: string | null;
  runtime?: ImplementerRuntimeKind | null;
  /** The bound plugins (by name, in order). Editable only where the form is given plugin options. */
  harnessProfiles?: string[];
  reasoning?: ReasoningLevel | null;
  /** The agent that reviews this one's runs; blank or null = none. */
  adversaryKey?: string | null;
  /** Reviews per run, 1-5; null = none set. */
  adversaryRounds?: number | null;
  /** Run the repository's tests on a review copy before each review. Needs an adversary. */
  adversaryRunTests?: boolean;
  /** Give the adversary read-only tools over a review copy. Needs an adversary. */
  adversaryTools?: boolean;
  /** Confirm each CRITICAL or HIGH finding with one more call. Needs an adversary. */
  adversaryVerify?: boolean;
  /** The agent that makes the verifier call instead of the adversary. Needs `adversaryVerify`. */
  adversaryVerifierKey?: string | null;
}

const REASONING_OPTIONS: { label: string; value: '' | ReasoningLevel }[] = [
  { label: "Default (the model's own; an inherited model's agent decides)", value: '' },
  { label: 'Off', value: 'off' },
  { label: 'Low', value: 'low' },
  { label: 'Medium', value: 'medium' },
  { label: 'High', value: 'high' },
];

const RUNTIME_OPTIONS: { label: string; value: '' | ImplementerRuntimeKind }[] = [
  {
    label: 'Default (workspace.implementerRuntime; workspace.agentRunRuntime for agent runs)',
    value: '',
  },
  { label: 'Mastra tool loop', value: 'mastra' },
  { label: 'Claude Code harness (Anthropic models only)', value: 'claude-code' },
  { label: 'Pi agent loop', value: 'pi' },
];

type FieldName =
  | 'key'
  | 'name'
  | 'description'
  | 'modelSpec'
  | 'inheritsModelFrom'
  | 'systemPrompt'
  | 'skills'
  | 'mcpConnection'
  | 'credential'
  | 'reasoning'
  | 'runtime';

/** Per-field hint and placeholder copy — each caller explains the fields in its own terms. */
export type AgentFormCopy = Partial<Record<FieldName, { hint?: string; placeholder?: string }>>;

/** What a key may contain; the gateway enforces the same set. */
export const AGENT_KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
export const AGENT_KEY_HINT =
  'Letters, digits, dot, dash and underscore. It cannot be changed after creation.';

/** An agent a sub-role can inherit its model from. */
export interface ParentAgentOption {
  key: string;
  name: string;
  modelSpec: string | null;
}

function providerOf(spec: string | null | undefined): string | null {
  const provider = spec?.split('/')[0]?.trim().toLowerCase();
  return provider ? provider : null;
}

/**
 * The create / edit body of an Agent modal, shared by the GLOBAL agent library
 * and the per-team overrides section. `create` adds the key field, the
 * `scopeFields` slot and "(optional)" on the optional labels; `edit` puts name
 * and description side by side. The credential override renders only when
 * `credentials` is passed, and the runtime only with `showRuntime` (changing it
 * takes a platform admin).
 */
export function AgentFormFields({
  copy = {},
  credentials,
  disabled = false,
  harnessProfiles,
  keyLocked = false,
  keyNote,
  mcpConnections,
  mode,
  onChange,
  parentAgents,
  scopeFields,
  showAdversary = false,
  showRuntime = false,
  skillEditorLabel,
  skillEmptyHint,
  skills,
  toolKeysInheritHint,
  value,
}: {
  copy?: AgentFormCopy;
  credentials?: ProviderCredentialRow[];
  /** Every field read-only, for an agent that is deactivated. */
  disabled?: boolean;
  /**
   * The plugins this caller may bind: every approved one for a platform admin, only those the
   * team has enabled for a team admin. Passing it makes the list editable; without it a bound
   * list is shown read-only.
   */
  harnessProfiles?: PluginOption[];
  /** Create only: the key is fixed, because the agent overrides the platform agent of that key. */
  keyLocked?: boolean;
  /** Create only: an extra line under the key hint. */
  keyNote?: string;
  mcpConnections: McpConnectionRow[];
  mode: 'create' | 'edit';
  onChange: (patch: Partial<AgentFormValue>) => void;
  /**
   * Agents whose model a sub-role may inherit. Without it (a caller that cannot read the
   * platform library) the parent is typed as a key.
   */
  parentAgents?: ParentAgentOption[];
  /** Create only: scope pickers rendered under the key / name row. */
  scopeFields?: ReactNode;
  /** Render the adversary fieldset. Only the platform-admin library may change the pairing. */
  showAdversary?: boolean;
  /** Render the runtime picker. Only the platform-admin library may change it. */
  showRuntime?: boolean;
  /** Label on the add-skill Combobox while no skill is attached. */
  skillEditorLabel?: string;
  skillEmptyHint?: string;
  skills: SkillOption[];
  toolKeysInheritHint?: string;
  value: AgentFormValue;
}) {
  const optional = (label: string) => (mode === 'create' ? `${label} (optional)` : label);
  // An own model wins over an inherited one, so a row carrying both starts as "own".
  const [modelMode, setModelMode] = useState<'own' | 'inherit'>(
    !value.modelSpec && value.inheritsModelFrom ? 'inherit' : 'own'
  );
  // The two model bindings are alternatives, but a mis-click must not destroy typed data:
  // the side being left is remembered and put back when the person switches back.
  const stashed = useRef<{
    modelSpec?: string | null;
    credentialId?: string | null;
    inheritsModelFrom?: string | null;
  }>({});
  const parentSpec = parentAgents?.find((a) => a.key === value.inheritsModelFrom)?.modelSpec;
  const modelProvider = providerOf(modelMode === 'own' ? value.modelSpec : parentSpec);
  // A credential only works for its own provider, so offer just the matching ones — plus the
  // one already chosen, so a stale pick stays visible instead of silently vanishing.
  const credentialOptions = (credentials ?? []).filter(
    (c) =>
      !modelProvider || c.provider.toLowerCase() === modelProvider || c.id === value.credentialId
  );
  const toolKeys = value.toolKeys ?? null;

  const nameInput = (
    <Input
      hint={copy.name?.hint}
      label="Name"
      onChange={(e) => onChange({ name: e.target.value })}
      placeholder={copy.name?.placeholder}
      required
      value={value.name}
    />
  );
  const descriptionInput = (
    <Input
      hint={copy.description?.hint}
      label={optional('Description')}
      onChange={(e) => onChange({ description: e.target.value })}
      placeholder={copy.description?.placeholder}
      value={value.description ?? ''}
    />
  );

  return (
    <fieldset className="m-0 min-w-0 space-y-4 border-0 p-0" disabled={disabled}>
      {mode === 'create' ? (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              error={
                value.key && !AGENT_KEY_PATTERN.test(value.key)
                  ? 'Use letters, digits, dot, dash or underscore only.'
                  : undefined
              }
              hint={
                keyLocked
                  ? 'Fixed: this overrides the platform-wide agent with this key.'
                  : [copy.key?.hint ?? AGENT_KEY_HINT, keyNote].filter(Boolean).join(' ')
              }
              label="Key"
              onChange={(e) => onChange({ key: e.target.value })}
              placeholder={copy.key?.placeholder}
              readOnly={keyLocked}
              required
              value={value.key ?? ''}
            />
            {nameInput}
          </div>
          {scopeFields}
          {descriptionInput}
        </>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {nameInput}
          {descriptionInput}
        </div>
      )}
      <RadioGroup
        legend="Model"
        name="agent-model-mode"
        onChange={(next) => {
          if (next === modelMode) {
            return;
          }
          setModelMode(next);
          // The two bindings are alternatives: choosing one clears the other (and remembers it).
          if (next === 'own') {
            stashed.current.inheritsModelFrom = value.inheritsModelFrom;
            onChange({
              credentialId: stashed.current.credentialId ?? value.credentialId ?? null,
              inheritsModelFrom: '',
              modelSpec: stashed.current.modelSpec ?? value.modelSpec ?? '',
            });
          } else {
            stashed.current.modelSpec = value.modelSpec;
            stashed.current.credentialId = value.credentialId;
            onChange({
              credentialId: null,
              inheritsModelFrom: stashed.current.inheritsModelFrom ?? value.inheritsModelFrom ?? '',
              modelSpec: '',
            });
          }
        }}
        options={[
          {
            description: 'Pick the exact model this agent calls.',
            label: 'Own model',
            value: 'own',
          },
          {
            description: "Use another agent's model, so changing it there changes it here.",
            label: 'Inherit from another agent',
            value: 'inherit',
          },
        ]}
        value={modelMode}
      />
      {modelMode === 'own' ? (
        <ModelSpecPicker
          hint={copy.modelSpec?.hint}
          kind="CHAT"
          label="Model spec"
          onChange={(modelSpec) => onChange({ modelSpec })}
          placeholder={copy.modelSpec?.placeholder}
          value={value.modelSpec ?? ''}
        />
      ) : parentAgents ? (
        <Combobox
          hint={copy.inheritsModelFrom?.hint}
          label="Inherit model from"
          onChange={(v) => onChange({ inheritsModelFrom: v })}
          options={parentAgents
            .filter((a) => a.key !== value.key)
            .map((a) => ({
              label: `${a.name} (${a.key})${a.modelSpec ? ` — ${a.modelSpec}` : ''}`,
              textValue: `${a.name} ${a.key}`,
              value: a.key,
            }))}
          placeholder="Choose an agent…"
          value={value.inheritsModelFrom ?? ''}
        />
      ) : (
        <Input
          hint={copy.inheritsModelFrom?.hint}
          label="Inherit model from (agent key)"
          onChange={(e) => onChange({ inheritsModelFrom: e.target.value })}
          placeholder={copy.inheritsModelFrom?.placeholder}
          value={value.inheritsModelFrom ?? ''}
        />
      )}
      <Combobox
        hint={
          copy.reasoning?.hint ??
          'How hard the model thinks before it answers. Anthropic, OpenAI and Google models honour it; other providers ignore it. More reasoning costs more output tokens.'
        }
        label={optional('Reasoning')}
        onChange={(v) => onChange({ reasoning: (v || null) as ReasoningLevel | null })}
        options={REASONING_OPTIONS}
        value={value.reasoning ?? ''}
      />
      <Textarea
        hint={copy.systemPrompt?.hint}
        label={optional('System prompt')}
        onChange={(e) => onChange({ systemPrompt: e.target.value })}
        placeholder={copy.systemPrompt?.placeholder}
        rows={mode === 'create' ? 8 : 10}
        value={value.systemPrompt ?? ''}
      />
      <ToolKeysEditor
        inheritHint={toolKeysInheritHint}
        mcpSelected={Boolean(value.mcpConnectionId)}
        onChange={(v) => onChange({ toolKeys: v })}
        value={toolKeys}
      />
      <FieldWrapper hint={copy.skills?.hint} label="Skills">
        <SkillRefEditor
          emptyHint={skillEmptyHint}
          label={skillEditorLabel}
          onChange={(refs) => onChange({ skillRefs: refs })}
          refs={value.skillRefs ?? []}
          skills={skills}
        />
      </FieldWrapper>
      <Combobox
        hint={copy.mcpConnection?.hint}
        label={optional('MCP connection')}
        onChange={(v) => {
          // A custom tool list without `mcp` never loads the server's tools, so tick it for them.
          const needsMcpTool = v && toolKeys !== null && !toolKeys.includes('mcp');
          onChange({
            mcpConnectionId: v || null,
            ...(needsMcpTool ? { toolKeys: [...toolKeys, 'mcp'] } : {}),
          });
        }}
        options={[
          { label: 'None', value: '' },
          ...mcpConnections.map((c) => ({
            label: `${c.name ?? 'Unnamed server'}${c.config?.url ? ` — ${c.config.url}` : ''}`,
            value: c.id,
          })),
        ]}
        value={value.mcpConnectionId ?? ''}
      />
      {showRuntime && (
        <Combobox
          hint={
            copy.runtime?.hint ??
            'The loop that drives this agent where it works in a workspace. Pinned per run the first time the run uses the agent.'
          }
          label={optional('Runtime')}
          onChange={(v) => onChange({ runtime: (v || null) as ImplementerRuntimeKind | null })}
          options={RUNTIME_OPTIONS}
          value={value.runtime ?? ''}
        />
      )}
      {showAdversary && (
        <fieldset className="m-0 min-w-0 space-y-3 rounded-lg border border-ink-500/60 p-3">
          <legend className="px-1 text-sm font-medium text-paper-200">Adversary</legend>
          <p className="text-sm text-paper-400">
            An agent that reviews this agent&rsquo;s agent runs. The adversary runs on its own
            model. A launch can swap that model for an allowlisted one and lower the number of
            reviews, but never switch the adversary off.
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              hint="Leave blank for None."
              label="Adversary agent key"
              list="adversary-agent-keys"
              onChange={(e) => onChange({ adversaryKey: e.target.value })}
              placeholder="None"
              value={value.adversaryKey ?? ''}
            />
            <datalist id="adversary-agent-keys">
              {(parentAgents ?? []).map((a) => (
                <option key={a.key} value={a.key} />
              ))}
            </datalist>
            <Input
              hint="Whole number, 1 to 5. Needs an adversary agent."
              inputMode="numeric"
              label="Reviews per run (1–5)"
              max={5}
              min={1}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                onChange({ adversaryRounds: Number.isNaN(n) ? null : n });
              }}
              type="number"
              value={value.adversaryRounds ?? ''}
            />
          </div>
          <div className="space-y-2">
            {!value.adversaryKey?.trim() && (
              <p className="text-xs text-paper-500">
                These need an adversary agent; without one they are off.
              </p>
            )}
            <Checkbox
              checked={Boolean(value.adversaryKey?.trim()) && value.adversaryRunTests === true}
              disabled={!value.adversaryKey?.trim()}
              hint="Before each review, set up a copy of the repository at the base commit, apply the change and run the repository’s test command there (no network, the base commit’s test files; a changed manifest is installed offline from what setup fetched). A failing run is a HIGH finding the adversary may withdraw with a reason."
              label="Run the tests before each review"
              onChange={(e) => onChange({ adversaryRunTests: e.target.checked })}
            />
            <Checkbox
              checked={Boolean(value.adversaryKey?.trim()) && value.adversaryTools === true}
              disabled={!value.adversaryKey?.trim()}
              hint="Read a file, list a directory and search a copy of the change. No writing, no shell, no network; each tool call is a step, capped by agentRun.adversaryMaxSteps."
              label="Give the adversary read-only tools"
              onChange={(e) => onChange({ adversaryTools: e.target.checked })}
            />
            <Checkbox
              checked={Boolean(value.adversaryKey?.trim()) && value.adversaryVerify === true}
              disabled={!value.adversaryKey?.trim()}
              hint="One more call, by the adversary or the verifier agent below, must confirm each new CRITICAL or HIGH finding; one it does not confirm is downgraded to MEDIUM."
              label="Verify blocking findings"
              onChange={(e) =>
                onChange({
                  adversaryVerify: e.target.checked,
                  ...(e.target.checked ? {} : { adversaryVerifierKey: '' }),
                })
              }
            />
            <Input
              disabled={!(value.adversaryKey?.trim() && value.adversaryVerify === true)}
              hint="The agent that makes the verifier call, on its own model. Leave blank for the adversary itself. Needs Verify blocking findings."
              label="Verifier agent key"
              list="adversary-agent-keys"
              onChange={(e) => onChange({ adversaryVerifierKey: e.target.value })}
              placeholder="The adversary"
              value={value.adversaryVerifierKey ?? ''}
            />
          </div>
        </fieldset>
      )}
      {(harnessProfiles || (value.harnessProfiles?.length ?? 0) > 0) && (
        <FieldWrapper
          hint="Claude Code plugins this agent loads, in order: their instructions are appended in list order and their tools are combined. Needs the Claude Code runtime, is not inherited, and two plugins that hold a plugin of the same name cannot be bound together."
          label={optional('Plugins')}
        >
          <PluginListEditor
            onChange={(next) => onChange({ harnessProfiles: next })}
            options={harnessProfiles}
            value={value.harnessProfiles ?? []}
          />
        </FieldWrapper>
      )}
      {credentials && (
        <Combobox
          hint={copy.credential?.hint}
          label={optional('Credential override')}
          onChange={(v) => onChange({ credentialId: v || null })}
          options={[
            { label: 'None (system default)', value: '' },
            ...credentialOptions.map((c) => ({
              label: `${c.provider} ···${c.lastFour}`,
              value: c.id,
            })),
          ]}
          value={value.credentialId ?? ''}
        />
      )}
    </fieldset>
  );
}
