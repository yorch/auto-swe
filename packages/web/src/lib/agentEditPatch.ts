import type { AgentRow, UpdateAgentBody } from '@/hooks/useAgentLibrary';

type NullableTextKey = 'description' | 'modelSpec' | 'inheritsModelFrom' | 'systemPrompt';
const NULLABLE_TEXT_KEYS: readonly NullableTextKey[] = [
  'description',
  'modelSpec',
  'inheritsModelFrom',
  'systemPrompt',
];

function sameList(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * The PUT body for an edited Agent: only the fields that changed. Resending an
 * unchanged `systemPrompt` is not harmless — the gateway treats any prompt in
 * the body as an edit, rescans it and resets `isVerified`, so renaming a
 * verified built-in used to strip its verification. An emptied optional text
 * field is sent as `null` so it actually clears.
 */
export function buildAgentUpdate(original: AgentRow, draft: AgentRow): UpdateAgentBody {
  const body: UpdateAgentBody = {};
  const name = draft.name.trim();
  if (name !== original.name) {
    body.name = name;
  }
  for (const key of NULLABLE_TEXT_KEYS) {
    const before = original[key] ?? '';
    const after = draft[key] ?? '';
    // The prompt is compared verbatim; the short fields ignore stray whitespace.
    const next = key === 'systemPrompt' ? after : after.trim();
    if (next !== before) {
      body[key] = next === '' ? null : next;
    }
  }
  if (!sameList(original.toolKeys, draft.toolKeys)) {
    body.toolKeys = draft.toolKeys;
  }
  if ((draft.mcpConnectionId ?? null) !== (original.mcpConnectionId ?? null)) {
    body.mcpConnectionId = draft.mcpConnectionId ?? null;
  }
  if ((draft.credentialId ?? null) !== (original.credentialId ?? null)) {
    body.credentialId = draft.credentialId ?? null;
  }
  // Sent only when changed: a team admin's edit that restates it is fine, but a
  // body that never names it is what keeps the runtime an admin chose.
  if ((draft.runtime ?? null) !== (original.runtime ?? null)) {
    body.runtime = draft.runtime ?? null;
  }
  // Same rule: only an ADMIN may change it, and a body that never names it keeps the binding.
  const draftProfiles = draft.harnessProfiles ?? [];
  const originalProfiles = original.harnessProfiles ?? [];
  if (
    draftProfiles.length !== originalProfiles.length ||
    draftProfiles.some((name, i) => name !== originalProfiles[i])
  ) {
    body.harnessProfiles = draftProfiles;
  }
  if ((draft.reasoning ?? null) !== (original.reasoning ?? null)) {
    body.reasoning = draft.reasoning ?? null;
  }
  // Sent only when changed, like the runtime: the pairing is an admin's to change.
  const draftAdversaryKey = draft.adversaryKey?.trim() || null;
  if (draftAdversaryKey !== (original.adversaryKey ?? null)) {
    body.adversaryKey = draftAdversaryKey;
  }
  if ((draft.adversaryRounds ?? null) !== (original.adversaryRounds ?? null)) {
    body.adversaryRounds = draft.adversaryRounds ?? null;
  }
  // The grounding switches need a key: with none, each is off, and one that was on is sent off.
  for (const flag of ['adversaryRunTests', 'adversaryTools', 'adversaryVerify'] as const) {
    const next = draftAdversaryKey !== null && draft[flag] === true;
    if (next !== (original[flag] ?? false)) {
      body[flag] = next;
    }
  }
  // The verifier needs the key and the verifier switch: without them it is cleared.
  const draftVerifierKey =
    draftAdversaryKey !== null && draft.adversaryVerify === true
      ? draft.adversaryVerifierKey?.trim() || null
      : null;
  if (draftVerifierKey !== (original.adversaryVerifierKey ?? null)) {
    body.adversaryVerifierKey = draftVerifierKey;
  }
  const beforeSkills = original.skillRefs.map((r) => r.skillId);
  const afterSkills = draft.skillRefs.map((r) => r.skillId);
  if (!sameList(beforeSkills, afterSkills)) {
    body.skillRefs = afterSkills.map((skillId, sortOrder) => ({ skillId, sortOrder }));
  }
  return body;
}

/**
 * A new agent's pairing as an edit would send it: keys trimmed, and the verifier dropped unless
 * there is an adversary key and the verifier switch is on (the gateway refuses it otherwise).
 */
export function normaliseAdversaryCreate<
  T extends {
    adversaryKey?: string | null;
    adversaryVerify?: boolean;
    adversaryVerifierKey?: string | null;
  },
>(form: T): T {
  const adversaryKey = form.adversaryKey?.trim() || undefined;
  const verifierKey =
    adversaryKey && form.adversaryVerify === true
      ? form.adversaryVerifierKey?.trim() || undefined
      : undefined;
  const { adversaryVerifierKey: _dropped, ...rest } = form;
  return {
    ...rest,
    ...(form.adversaryKey !== undefined ? { adversaryKey: adversaryKey ?? '' } : {}),
    ...(verifierKey ? { adversaryVerifierKey: verifierKey } : {}),
  } as T;
}
