'use client';

import Link from 'next/link';
import { type FormEvent, type KeyboardEvent, useEffect, useState } from 'react';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Input } from '@/components/ui/Input';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import type { SettingScope, SettingSource, SettingView } from '@/hooks/useConfigSettings';
import { splitFirstSentence } from '@/lib/firstSentence';
import { writeAccessLabel } from '@/lib/roleLabels';
import { cn, FOCUS_RING } from '@/lib/utils';

/**
 * One editable setting, rendered from its definition rather than hand-written.
 * The input type comes from the shape of the value, and everything that tells
 * the operator *why* the current value is what it is — the source scope, the
 * default, whether a run has it frozen — is shown alongside it.
 */

const SOURCE_LABELS: Record<SettingSource, string> = {
  CHANNEL: 'Channel override',
  DEFAULT: 'Built-in default',
  GLOBAL: 'Platform-wide',
  ORGANIZATION: 'Organization override',
  PINNED: 'Frozen by the run',
  TEAM: 'Team override',
  WORKFLOW_TEMPLATE: 'Template override',
};

/// Muted for the two "nobody set this" sources, so a scanned list makes the
/// deliberately-configured values stand out from the inherited ones.
const SOURCE_TONE: Record<SettingSource, BadgeTone> = {
  CHANNEL: 'accent',
  DEFAULT: 'muted',
  GLOBAL: 'neutral',
  ORGANIZATION: 'accent',
  PINNED: 'warning',
  TEAM: 'accent',
  WORKFLOW_TEMPLATE: 'accent',
};

const SCOPE_NOUN: Record<SettingScope, string> = {
  CHANNEL: 'per channel',
  GLOBAL: 'platform-wide',
  ORGANIZATION: 'per organization',
  TEAM: 'per team',
  WORKFLOW_TEMPLATE: 'per workflow template',
};

function formatValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.join(', ');
  }
  return typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value);
}

/// A list setting is edited as comma-separated text; blanks are dropped so a
/// trailing comma does not save an empty entry the schema would reject.
function parseList(draft: string): string[] {
  return draft
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** What happened to this one row's last save or removal. */
export type SettingRowStatus =
  | { phase: 'saving' }
  | { phase: 'saved'; warnings?: string[] }
  | { phase: 'error'; message: string };

export function SettingRow({
  setting,
  scope,
  scopeKey,
  canWriteHere,
  onSave,
  onClear,
  onEdit,
  onDirtyChange,
  status,
  sourceHref,
  grantsHref,
}: {
  setting: SettingView;
  /// The scope currently being viewed, used only to word the disabled reason.
  scope: SettingScope;
  /// Identity of the whole selection being viewed (scope plus the team, organization or channel id), which
  /// `scope` alone cannot give: two teams are the same `TEAM`. A change drops
  /// the draft even when the inherited value is equal across the two views,
  /// so Save can never write an override the operator did not mean at the
  /// new scope.
  scopeKey: string;
  /// The server's verdict on whether this actor may write this key at this
  /// scope — role floor, allowed scopes and grants together. The row stays
  /// visible when false, because seeing the inherited value is the point of
  /// scoping the view; only the controls are disabled.
  canWriteHere: boolean;
  onSave: (value: unknown) => void;
  onClear: () => void;
  /// Called when the person starts editing, so a stale saved/error line clears.
  onEdit: () => void;
  /// Reports whether this row holds an unsaved draft, so the page can count them, guard
  /// navigation and keep a dirty row visible. Reports `false` again when the row unmounts.
  onDirtyChange?: (key: string, dirty: boolean) => void;
  status?: SettingRowStatus;
  /// Where the value shown was set, when that is a view the page can open.
  sourceHref?: string;
  /// Set for someone who may open Config grants; the "needs a role" line then links there.
  grantsHref?: string;
}) {
  const busy = status?.phase === 'saving';
  const [draft, setDraft] = useState<string>(() => formatValue(setting.value));
  const [boolDraft, setBoolDraft] = useState<boolean>(() => setting.value === true);

  // Re-seed from the server whenever the resolved value changes (after a save)
  // or the viewed scope does, so the field never shows a stale edit. The scope
  // is a dependency of its own because the value can be identical in both views.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `scopeKey` is a reset trigger, not a value read in the body
  useEffect(() => {
    setDraft(formatValue(setting.value));
    setBoolDraft(setting.value === true);
  }, [setting.value, scopeKey]);

  const isBoolean = typeof setting.defaultValue === 'boolean';
  const isNumber = typeof setting.defaultValue === 'number';
  const isList = Array.isArray(setting.defaultValue);
  const hasOverrideHere = setting.overrideAtScope !== undefined;

  const parsedDraft = isBoolean
    ? boolDraft
    : isNumber
      ? Number(draft)
      : isList
        ? parseList(draft)
        : draft;
  // `Number('')` is 0, so an emptied field must be refused here or Save would write 0 — which
  // for a cap, timeout or limit can mean "unlimited" or "off".
  const numberError = !isNumber
    ? undefined
    : draft.trim() === ''
      ? 'Enter a number'
      : Number.isFinite(Number(draft))
        ? undefined
        : 'Must be a number';
  const invalidNumber = numberError !== undefined;
  const dirty = isBoolean ? boolDraft !== setting.value : formatValue(setting.value) !== draft;
  // Thresholds and rates need a decimal keypad on a phone; whole-number knobs keep the numeric one.
  const decimalNumber = isNumber && !Number.isInteger(setting.defaultValue);

  useEffect(() => {
    onDirtyChange?.(setting.key, dirty);
  }, [dirty, onDirtyChange, setting.key]);
  useEffect(
    () => () => {
      onDirtyChange?.(setting.key, false);
    },
    [onDirtyChange, setting.key]
  );

  const discard = () => {
    onEdit();
    setDraft(formatValue(setting.value));
    setBoolDraft(setting.value === true);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (dirty && !busy && !invalidNumber && canWriteHere) {
      onSave(parsedDraft);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && dirty && !busy) {
      event.stopPropagation();
      discard();
    }
  };

  const unitId = `setting-${setting.key}-unit`;
  const unit = setting.unit ?? (isList ? 'comma-separated' : undefined);
  const sourceBadge = (
    <Badge tone={SOURCE_TONE[setting.source]} variant="outline">
      {SOURCE_LABELS[setting.source]}
    </Badge>
  );

  return (
    <div
      className={cn(
        'border-t border-ink-600 py-5 first:border-t-0 first:pt-1',
        dirty &&
          '-mx-3 rounded-lg border-t-transparent border-l-2 border-l-warning-400 bg-warning-400/10 px-3'
      )}
      data-dirty={dirty || undefined}
    >
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_18rem] md:gap-8">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {isBoolean ? (
              <span className="text-sm font-medium text-paper-100">{setting.label}</span>
            ) : (
              <label
                className="text-sm font-medium text-paper-100"
                htmlFor={`setting-${setting.key}`}
              >
                {setting.label}
              </label>
            )}
            {dirty && (
              <Badge tone="warning" variant="outline">
                Unsaved
              </Badge>
            )}
            {setting.restartRequired && (
              <Badge tone="warning" variant="outline">
                Restart required
              </Badge>
            )}
            {setting.runPinned && (
              <Badge
                title="Each run keeps the value it started with"
                tone="neutral"
                variant="outline"
              >
                Frozen per run
              </Badge>
            )}
          </div>
          <code className="mt-0.5 block break-all font-mono text-xs text-paper-500">
            {setting.key}
          </code>
          <SettingDescription text={setting.description} />
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {sourceHref ? (
              <Link
                className={cn('rounded-md hover:brightness-125', FOCUS_RING)}
                href={sourceHref}
                title="Open the view where this value was set"
              >
                {sourceBadge}
              </Link>
            ) : (
              sourceBadge
            )}
            <Badge tone="muted" variant="text">
              Default{' '}
              <span className="ml-1 font-mono text-paper-300">
                {formatValue(setting.defaultValue) || '(empty)'}
              </span>
            </Badge>
            <span aria-hidden className="text-paper-600">
              ·
            </span>
            <Badge tone="muted" variant="text">
              Needs {writeAccessLabel(setting.writeAccess)}
            </Badge>
          </div>
        </div>

        <form
          className="flex w-full min-w-0 flex-col gap-2"
          noValidate
          onKeyDown={onKeyDown}
          onSubmit={submit}
        >
          {isBoolean ? (
            <ToggleSwitch
              checked={boolDraft}
              disabled={!canWriteHere || busy || setting.redacted}
              // The visually hidden prefix gives the switch the setting's name
              // instead of just its state.
              label={
                <>
                  <span className="sr-only">{setting.label}: </span>
                  {boolDraft ? 'Enabled' : 'Disabled'}
                  {dirty && <span className="ml-1.5 text-warning-400">(unsaved)</span>}
                </>
              }
              onChange={() => {
                onEdit();
                setBoolDraft((current) => !current);
              }}
            />
          ) : (
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  aria-describedby={unit ? unitId : undefined}
                  className={cn(isNumber && 'tabular-nums', isList && 'font-mono text-sm')}
                  disabled={!canWriteHere || busy || setting.redacted}
                  error={numberError}
                  id={`setting-${setting.key}`}
                  inputMode={isNumber ? (decimalNumber ? 'decimal' : 'numeric') : undefined}
                  onChange={(e) => {
                    onEdit();
                    setDraft(e.target.value);
                  }}
                  // Withheld by the server for anyone below the setting's role.
                  placeholder={
                    setting.redacted
                      ? `Hidden — ${writeAccessLabel(setting.writeAccess)} only`
                      : undefined
                  }
                  value={setting.redacted ? '' : draft}
                />
              </div>
              {unit && (
                <span
                  className={cn(
                    'shrink-0 pt-2 text-xs text-paper-500',
                    isList ? 'sr-only' : 'max-w-24 break-words'
                  )}
                  id={unitId}
                >
                  {unit}
                </span>
              )}
            </div>
          )}
          {isList && !setting.redacted && (
            <p aria-hidden className="text-xs text-paper-500">
              Separate entries with commas
            </p>
          )}
          {canWriteHere && (
            <div
              className={cn(
                'flex flex-wrap items-center gap-2',
                // Nothing to act on: keep the row to the control alone.
                !dirty && !hasOverrideHere && status?.phase !== 'saved' && 'hidden'
              )}
            >
              {/* Out of the way while the value is clean; it appears, in the primary look, once
                  there is something to save, so the one edited row on a long page stands out. */}
              <Button
                className={cn(!dirty && 'hidden')}
                disabled={busy || !dirty || invalidNumber}
                size="sm"
                type="submit"
                variant="primary"
              >
                {status?.phase === 'saving' ? 'Saving…' : 'Save'}
              </Button>
              {dirty && (
                <Button disabled={busy} onClick={discard} size="sm" variant="ghost">
                  Discard
                </Button>
              )}
              {!dirty && hasOverrideHere && (
                <Button disabled={busy} onClick={onClear} size="sm" variant="ghost">
                  {busy ? 'Removing…' : 'Remove override (inherit)'}
                </Button>
              )}
              {status?.phase === 'saved' && !dirty && (
                <span
                  className="inline-flex items-center gap-1 text-xs text-success-400"
                  role="status"
                >
                  <Icon name="check" size={12} />
                  Saved
                </span>
              )}
            </div>
          )}
          {status?.phase === 'saved' &&
            !dirty &&
            status.warnings?.map((warning) => (
              <p className="mt-2 text-sm text-warning-400" key={warning} role="status">
                {warning}
              </p>
            ))}
          {status?.phase === 'error' && (
            <p className="text-xs text-danger-400" role="alert">
              {status.message}
            </p>
          )}
          {!canWriteHere && (
            <p className="flex items-start gap-1.5 text-xs leading-relaxed text-paper-500">
              <Icon className="mt-0.5" name="lock" size={12} />
              <span>
                {!setting.overridableAt.includes(scope) && scope !== 'GLOBAL' ? (
                  setting.overridableAt.length ? (
                    `Can only be set ${['platform-wide', ...setting.overridableAt.map((o) => SCOPE_NOUN[o])].join(', ')}.`
                  ) : (
                    'Can only be set platform-wide.'
                  )
                ) : (
                  <>
                    Changing this needs a {writeAccessLabel(setting.writeAccess)}.
                    {grantsHref && (
                      <>
                        {' '}
                        <Link
                          className="text-paper-100 underline decoration-paper-600 underline-offset-2 hover:decoration-current"
                          href={grantsHref}
                        >
                          Delegate it with a config grant
                        </Link>
                        .
                      </>
                    )}
                  </>
                )}
              </span>
            </p>
          )}
          {canWriteHere && hasOverrideHere && setting.source !== 'DEFAULT' && !dirty && (
            <p className="text-xs text-paper-500">
              Override set at this scope. Removing it makes this scope inherit the broader value.
            </p>
          )}
        </form>
      </div>
    </div>
  );
}

/** The first sentence, with the rest behind a "More" disclosure. */
function SettingDescription({ text }: { text: string }) {
  const { first, rest } = splitFirstSentence(text);
  return (
    <div className="mt-2 max-w-prose text-sm leading-relaxed text-paper-400">
      <p>{first}</p>
      {rest && (
        <details className="group mt-1">
          <summary
            className={cn(
              'w-fit cursor-pointer rounded-md text-xs text-paper-500 hover:text-paper-300',
              FOCUS_RING,
            )}
          >
            <span className="group-open:hidden">More</span>
            <span className="hidden group-open:inline">Less</span>
          </summary>
          <p className="mt-1">{rest}</p>
        </details>
      )}
    </div>
  );
}
