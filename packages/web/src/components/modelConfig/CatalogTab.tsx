'use client';

import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader, CardTitle } from '@/components/ui/Card';
import { Checkbox } from '@/components/ui/Checkbox';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { DataTable, type DataTableColumn } from '@/components/ui/DataTable';
import { EmptyState } from '@/components/ui/EmptyState';
import { Icon } from '@/components/ui/Icon';
import { Input } from '@/components/ui/Input';
import { Modal, ModalFooter } from '@/components/ui/Modal';
import { QueryBoundary } from '@/components/ui/QueryBoundary';
import { Select } from '@/components/ui/Select';
import { Table, Td, TRow } from '@/components/ui/Table';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { useDataTableSort } from '@/hooks/useDataTableSort';
import { useIntegrationConfigForm } from '@/hooks/useIntegrationConfigForm';
import {
  type CatalogEntryInput,
  type ModelSuggestion,
  type PriceHint,
  type PriceHintResult,
  useBatchCreateCatalogEntries,
  useCreateCatalogEntry,
  useDeleteCatalogEntry,
  useDiscoverModels,
  useDismissSuggestion,
  useModelCatalog,
  useModelSuggestions,
  usePriceHints,
  usePriceHintsBatch,
  useResetCatalogEntry,
  useUnpricedModels,
  useUpdateCatalogEntry,
} from '@/hooks/useModelCatalog';
import { errMsg } from '@/lib/errors';
import {
  divergesFromBuiltin,
  entrySpec,
  formatPrice,
  type ModelCatalogEntry,
  type ModelKind,
  type ModelStatus,
  parseModelFamily,
} from '@/lib/modelCatalog';
import { formatDate } from '@/lib/utils';

/** What an "Add model" starts from: blank, an unpriced spec, or a discovered model. */
interface NewEntryDraft {
  provider: string;
  modelId: string;
  kind?: ModelKind;
  displayName?: string | null;
}

const STATUS_TONE = { ACTIVE: 'success', DEPRECATED: 'warning', RETIRED: 'muted' } as const;

/** `DEPRECATED` → `Deprecated`, for an enum value shown as a label. */
const sentence = (v: string) => v.charAt(0) + v.slice(1).toLowerCase();
const kindLabel = (kind: ModelKind) => (kind === 'EMBEDDING' ? 'Embedding' : sentence(kind));
const usd = (n: number) => `$${n}`;

const CATALOG_COLUMNS: DataTableColumn<ModelCatalogEntry>[] = [
  {
    cell: (e) => <span className="font-mono text-xs">{entrySpec(e)}</span>,
    header: 'Model',
    id: 'model',
    primary: true,
    secondary: (e) =>
      e.displayName || e.notes ? (
        <>
          {e.displayName && <div>{e.displayName}</div>}
          {e.notes && <div>{e.notes}</div>}
        </>
      ) : null,
    sortable: true,
  },
  {
    cell: (e) => <span className="text-xs text-paper-300">{kindLabel(e.kind)}</span>,
    header: 'Kind',
    id: 'kind',
    sortable: true,
  },
  {
    cell: (e) => (
      <span className="text-xs text-paper-300 tabular-nums">
        {formatPrice(e)}
        {divergesFromBuiltin(e) && e.builtin && (
          <div className="text-xs text-warning-400">
            built-in is now {formatPrice({ ...e.builtin })}
            {e.builtin.status !== e.status && `, ${e.builtin.status.toLowerCase()}`}
          </div>
        )}
      </span>
    ),
    header: 'Price',
    id: 'price',
    sortable: true,
  },
  {
    cell: (e) => (
      <Badge dot tone={STATUS_TONE[e.status]}>
        {sentence(e.status)}
      </Badge>
    ),
    header: 'Status',
    id: 'status',
    sortable: true,
  },
  { cell: (e) => <SourceBadge entry={e} />, header: 'Source', id: 'source' },
];

/** What each sortable catalog column compares by; price orders by the input rate. */
const CATALOG_SORT = {
  kind: (e: ModelCatalogEntry) => e.kind,
  model: (e: ModelCatalogEntry) => entrySpec(e),
  price: (e: ModelCatalogEntry) => e.inputUsdPerMTok,
  status: (e: ModelCatalogEntry) => e.status,
};

/// The model catalog: the per-MTok prices every LLM and embedding call is
/// costed at. A model with no entry is recorded at $0, which USD budgets never
/// see — the unpriced panel lists the ones in use.
export function CatalogTab() {
  const [showRetired, setShowRetired] = useState(false);
  const {
    data: entries,
    error,
    isError,
    isFetching,
    refetch,
    isLoading,
  } = useModelCatalog({
    includeRetired: showRetired,
  });
  const [editing, setEditing] = useState<ModelCatalogEntry | null>(null);
  const [creating, setCreating] = useState<NewEntryDraft | null>(null);
  const [deleting, setDeleting] = useState<ModelCatalogEntry | null>(null);
  const [resetting, setResetting] = useState<ModelCatalogEntry | null>(null);
  const reset = useResetCatalogEntry();
  const del = useDeleteCatalogEntry();
  const { onSortChange, sort, sortRows } = useDataTableSort(CATALOG_SORT);

  return (
    <div className="space-y-6">
      <UnpricedPanel onAdd={(spec) => setCreating(splitSpec(spec))} />
      <DiscoveryPanel cataloged={entries ?? []} onAdd={setCreating} onEdit={setEditing} />
      <Card className="p-5 sm:p-6">
        <CardHeader>
          <CardTitle>Prices per million tokens</CardTitle>
          <div className="flex items-center gap-4">
            <ToggleSwitch
              checked={showRetired}
              label="Show retired"
              onChange={() => setShowRetired((v) => !v)}
            />
            <Button
              onClick={() => setCreating({ modelId: '', provider: '' })}
              size="sm"
              variant="primary"
            >
              <Icon name="plus" size={14} />
              Add model
            </Button>
          </div>
        </CardHeader>
        <p className="-mt-1 mb-4 max-w-3xl text-sm leading-relaxed text-paper-400">
          Built-in models follow the prices code ships until edited; an edit marks the row
          customized and keeps it. Edits reach the worker within the config cache window, and never
          reprice calls already recorded.
        </p>
        <QueryBoundary
          error={error}
          isError={isError}
          isFetching={isFetching}
          isLoading={isLoading}
          label="model catalog"
          onRetry={() => void refetch()}
        >
          <DataTable
            actions={(e) => (
              <>
                <Button onClick={() => setEditing(e)} size="sm" variant="secondary">
                  Edit
                </Button>
                {e.isBuiltIn && e.isCustomized && (
                  <Button onClick={() => setResetting(e)} size="sm" variant="ghost">
                    Reset
                  </Button>
                )}
                {!e.isBuiltIn && (
                  <Button onClick={() => setDeleting(e)} size="sm" variant="danger">
                    Delete
                  </Button>
                )}
              </>
            )}
            columns={CATALOG_COLUMNS}
            density="compact"
            empty={
              <EmptyState
                action={
                  <Button
                    onClick={() => setCreating({ modelId: '', provider: '' })}
                    size="sm"
                    variant="primary"
                  >
                    Add model
                  </Button>
                }
                hint="The gateway seeds the built-in models at startup."
                icon="coin"
                title="The catalog is empty"
              />
            }
            getRowId={(e) => e.id}
            onSortChange={onSortChange}
            revealActions={false}
            rows={sortRows(entries ?? [])}
            sort={sort}
          />
        </QueryBoundary>
      </Card>

      {(creating || editing) && (
        <EntryModal
          existing={editing}
          initial={creating}
          onClose={() => {
            setCreating(null);
            setEditing(null);
          }}
        />
      )}
      <ConfirmModal
        confirmLabel="Restore prices"
        message={`Restore the shipped prices for ${resetting ? entrySpec(resetting) : ''}? Your custom prices are discarded; calls already recorded keep the price they were charged at.`}
        onClose={() => setResetting(null)}
        onConfirm={async () => {
          // Awaited so ConfirmModal keeps the dialog open and shows a failure.
          if (resetting) {
            await reset.mutateAsync(resetting.id);
          }
        }}
        open={resetting !== null}
        pendingLabel="Restoring…"
        title="Restore shipped prices?"
      />
      <ConfirmModal
        confirmLabel="Delete"
        dangerous
        message={`Delete ${deleting ? entrySpec(deleting) : ''}? Calls to it will be recorded at $0 again.`}
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (deleting) {
            await del.mutateAsync(deleting.id);
          }
        }}
        open={deleting !== null}
        title="Delete model"
      />
    </div>
  );
}

function splitSpec(spec: string): { provider: string; modelId: string } {
  const slash = spec.indexOf('/');
  return slash === -1
    ? { modelId: spec, provider: '' }
    : { modelId: spec.slice(slash + 1), provider: spec.slice(0, slash).toLowerCase() };
}

function SourceBadge({ entry }: { entry: ModelCatalogEntry }) {
  if (!entry.isBuiltIn) {
    return <Badge tone="accent2">Custom</Badge>;
  }
  return entry.isCustomized ? (
    <Badge tone="warning">Customized</Badge>
  ) : (
    <Badge tone="neutral">Built-in</Badge>
  );
}

function UnpricedPanel({ onAdd }: { onAdd: (spec: string) => void }) {
  const { data } = useUnpricedModels();
  if (!data || data.length === 0) {
    return null;
  }
  return (
    <Card className="p-5 sm:p-6">
      <CardHeader>
        <CardTitle hint="Unpriced in use">Recorded at $0</CardTitle>
      </CardHeader>
      <p className="-mt-1 mb-4 max-w-3xl text-sm leading-relaxed text-paper-400">
        These models are configured or were called in the last 30 days, but nothing prices them, so
        their spend never reaches a USD budget. Add each one, or fix a misspelled spec.
      </p>
      <DataTable
        actions={(u) => (
          <Button onClick={() => onAdd(u.spec)} size="sm" variant="secondary">
            Add to catalog
          </Button>
        )}
        columns={[
          {
            cell: (u) => <span className="font-mono text-xs">{u.spec}</span>,
            header: 'Spec',
            id: 'spec',
            primary: true,
          },
          {
            cell: (u) => <span className="text-xs">{u.usedBy.join(', ')}</span>,
            header: 'Used by',
            id: 'used-by',
          },
          {
            cell: (u) => <span className="font-mono text-xs">{u.suggestion ?? '—'}</span>,
            header: 'Did you mean',
            id: 'suggestion',
          },
        ]}
        density="compact"
        getRowId={(u) => u.spec}
        revealActions={false}
        rows={data}
      />
    </Card>
  );
}

/// A discovered model's published price, from the batch hint call: what the
/// Add form would prefill. Only a suggestion; the catalog has no row yet.
function SuggestedPrice({ hint, loading }: { hint: PriceHint | undefined; loading: boolean }) {
  if (!hint) {
    return <span className="text-paper-500">{loading ? '…' : 'No published price'}</span>;
  }
  return (
    <span
      title={`Suggested by ${hint.source === 'provider' ? 'the provider listing' : 'the price list'} (${hint.matchedId})`}
    >
      <span className="text-paper-300">
        {usd(hint.inputUsdPerMTok)} / {usd(hint.outputUsdPerMTok)}
      </span>{' '}
      <span className="text-paper-500">
        per MTok · {hint.source === 'provider' ? 'listing' : 'price list'}
      </span>
    </span>
  );
}

/// What the discovery run stored: models a provider lists that nothing prices,
/// and priced ones it no longer lists. The run is scheduled; "Check providers
/// now" runs it on demand. Both are suggestions — adding one is still an admin
/// entering its price, and nothing here retires a model.
function DiscoveryPanel({
  cataloged,
  onAdd,
  onEdit,
}: {
  cataloged: ModelCatalogEntry[];
  onAdd: (draft: NewEntryDraft) => void;
  onEdit: (entry: ModelCatalogEntry) => void;
}) {
  const [showDismissed, setShowDismissed] = useState(false);
  const { data, error } = useModelSuggestions(showDismissed);
  const discover = useDiscoverModels();
  const dismiss = useDismissSuggestion();
  // Drop a model the moment it is added, without waiting for the next run.
  const bySpec = new Map(cataloged.map((e) => [entrySpec(e), e]));
  const fresh = (data?.suggestions ?? []).filter((s) => s.type === 'NEW' && !bySpec.has(s.spec));
  const retired = (data?.suggestions ?? []).filter(
    (s) => s.type === 'RETIREMENT_CANDIDATE' && bySpec.has(s.spec)
  );
  const failed = (data?.providers ?? []).filter((p) => p.error);
  const lastChecked = (data?.providers ?? []).reduce<string | null>(
    (latest, p) => (latest && latest > p.checkedAt ? latest : p.checkedAt),
    null
  );

  // Why the list is empty, because "nothing new" is only one of four reasons.
  const providers = data?.providers ?? [];
  const hiddenNew = data?.hiddenDismissed.NEW ?? 0;
  const emptyMessage =
    providers.length === 0
      ? 'No provider has been checked. Providers are listed through a global credential: add one, then run Check providers now.'
      : providers.every((p) => p.error)
        ? 'No provider could be listed, so nothing is known about new models. See the errors above.'
        : hiddenNew > 0
          ? `Nothing to show: ${hiddenNew} suggestion${hiddenNew === 1 ? ' is' : 's are'} dismissed. Turn on Show dismissed to see them.`
          : failed.length > 0
            ? 'Nothing new from the providers that could be listed.'
            : 'Nothing new — every listed model is priced.';

  const hintBatch = usePriceHintsBatch(
    fresh.map((m) => ({ modelId: m.modelId, provider: m.provider }))
  );
  const hintsBySpec = new Map(
    (hintBatch.data ?? []).map((h) => [`${h.provider}/${h.modelId}`, h.hints[0]])
  );

  // Bulk add: only a model with a suggested price can be ticked, and nothing is
  // written until the admin confirms the list of specs and prices.
  const batchCreate = useBatchCreateCatalogEntries();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const selectable = fresh.filter((m) => m.dismissedAt === null && hintsBySpec.get(m.spec));
  const chosen = selectable.filter((m) => selected.has(m.spec));
  const toggle = (spec: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(spec)) {
        next.add(spec);
      }
      return next;
    });
  // One request for the whole selection: the gateway adds all of it or none.
  const addChosen = async () => {
    await batchCreate.mutateAsync(
      chosen.flatMap((m) => {
        const hint = hintsBySpec.get(m.spec);
        return hint
          ? [
              {
                cacheReadMultiplier: hint.cacheReadMultiplier ?? null,
                cacheWrite1hMultiplier: hint.cacheWrite1hMultiplier ?? null,
                cacheWrite5mMultiplier: hint.cacheWrite5mMultiplier ?? null,
                displayName: m.displayName,
                inputUsdPerMTok: hint.inputUsdPerMTok,
                kind: m.kind,
                modelId: m.modelId,
                notes: `Price suggested by ${hintSourceName(hint, m.provider)} (${hint.matchedId}); added in bulk from discovery.`,
                outputUsdPerMTok: hint.outputUsdPerMTok,
                provider: m.provider,
              },
            ]
          : [];
      })
    );
    setSelected(new Set());
  };

  const dismissButton = (s: ModelSuggestion) => (
    <Button
      disabled={dismiss.isPending}
      onClick={() => dismiss.mutate({ dismiss: s.dismissedAt === null, id: s.id })}
      size="sm"
      variant="ghost"
    >
      {s.dismissedAt === null ? 'Dismiss' : 'Restore'}
    </Button>
  );

  return (
    <>
      <Card className="p-5 sm:p-6">
        <CardHeader>
          <CardTitle>Models the catalog lacks</CardTitle>
          <div className="flex items-center gap-4">
            <ToggleSwitch
              checked={showDismissed}
              label="Show dismissed"
              onChange={() => setShowDismissed((v) => !v)}
            />
            {chosen.length > 0 && (
              <Button onClick={() => setConfirmingBulk(true)} size="sm" variant="secondary">
                Add {chosen.length} at suggested prices
              </Button>
            )}
            <Button disabled={discover.isPending} onClick={() => discover.mutate()} size="sm">
              {discover.isPending ? 'Checking…' : 'Check providers now'}
            </Button>
          </div>
        </CardHeader>
        <p className="-mt-1 mb-4 max-w-3xl text-sm leading-relaxed text-paper-400">
          Providers are asked on a schedule, through each global provider credential. Nothing is
          added to the catalog until you add it — with its price.{' '}
          {lastChecked
            ? `Last checked ${formatDate(lastChecked)}.`
            : 'No provider has been checked yet.'}
        </p>
        {error && <Alert>{errMsg(error, 'Could not load suggestions')}</Alert>}
        {discover.error && <Alert>{errMsg(discover.error, 'Could not check providers')}</Alert>}
        {failed.map((p) => (
          <p className="mb-2 text-xs text-danger-400" key={p.provider}>
            {p.provider}: could not list models ({p.error}) at {formatDate(p.checkedAt)}.{' '}
            {p.lastSuccessAt
              ? `Its last complete listing was ${formatDate(p.lastSuccessAt)}.`
              : 'It has never been listed completely.'}
          </p>
        ))}
        {data && fresh.length === 0 ? (
          <p className="rounded-lg border border-dashed border-ink-400 px-4 py-3 text-sm text-paper-400">
            {emptyMessage}
          </p>
        ) : (
          <Table>
            <tbody>
              {fresh.map((m) => (
                <TRow key={m.id}>
                  <Td className="w-8 py-1.5">
                    {selectable.includes(m) && (
                      <Checkbox
                        checked={selected.has(m.spec)}
                        label={<span className="sr-only">Select {m.spec}</span>}
                        onChange={() => toggle(m.spec)}
                      />
                    )}
                  </Td>
                  <Td className="py-1.5">
                    <div className={`font-mono text-xs ${m.dismissedAt ? 'text-paper-500' : ''}`}>
                      {m.spec}
                    </div>
                    {m.displayName && <div className="text-xs text-paper-500">{m.displayName}</div>}
                  </Td>
                  <Td className="py-1.5 text-xs text-paper-300">{kindLabel(m.kind)}</Td>
                  <Td className="py-1.5 text-xs">
                    <SuggestedPrice hint={hintsBySpec.get(m.spec)} loading={hintBatch.isFetching} />
                  </Td>
                  <Td className="py-1.5 text-xs text-paper-500">
                    First seen {formatDate(m.firstSeenAt)}
                  </Td>
                  <Td className="py-1.5 text-right">
                    <Button
                      onClick={() =>
                        onAdd({
                          displayName: m.displayName,
                          kind: m.kind,
                          modelId: m.modelId,
                          provider: m.provider,
                        })
                      }
                      size="sm"
                      variant="ghost"
                    >
                      Add
                    </Button>
                    {dismissButton(m)}
                  </Td>
                </TRow>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      <ConfirmModal
        closeOnConfirm
        confirmLabel={`Add ${chosen.length}`}
        message={
          <div className="space-y-3">
            <p>
              Each model is added at its suggested price, and its notes say where the price came
              from. All of them are added, or none is. Check the figures against each provider's
              pricing page: they decide what USD budgets see.
            </p>
            <ul className="space-y-1 text-xs">
              {chosen.map((m) => {
                const hint = hintsBySpec.get(m.spec);
                return (
                  <li key={m.spec}>
                    <span className="font-mono">{m.spec}</span>
                    {hint &&
                      ` — ${usd(hint.inputUsdPerMTok)} / ${usd(hint.outputUsdPerMTok)} per MTok, from ${hintSourceName(hint, m.provider)}`}
                  </li>
                );
              })}
            </ul>
          </div>
        }
        onClose={() => setConfirmingBulk(false)}
        onConfirm={addChosen}
        open={confirmingBulk && chosen.length > 0}
        pendingLabel="Adding…"
        title={`Add ${chosen.length} model${chosen.length === 1 ? '' : 's'} to the catalog`}
      />

      {retired.length > 0 && (
        <Card className="p-5 sm:p-6">
          <CardHeader>
            <CardTitle hint="Possibly retired">Priced, but no longer listed</CardTitle>
          </CardHeader>
          <p className="-mt-1 mb-4 max-w-3xl text-sm leading-relaxed text-paper-400">
            A provider whose listing succeeded no longer lists these. Nothing is retired for you: a
            pinned agent version may still bill against one, and a provider may serve an alias it
            does not list. Edit the row to mark it deprecated or retired, or dismiss the flag.
          </p>
          <Table>
            <tbody>
              {retired.map((m) => (
                <TRow key={m.id}>
                  <Td className="py-1.5 font-mono text-xs">{m.spec}</Td>
                  <Td className="py-1.5 text-xs text-paper-500">
                    Not listed since {formatDate(m.firstSeenAt)}
                  </Td>
                  <Td className="py-1.5 text-right">
                    <Button
                      onClick={() => {
                        const entry = bySpec.get(m.spec);
                        if (entry) {
                          onEdit(entry);
                        }
                      }}
                      size="sm"
                      variant="ghost"
                    >
                      Edit
                    </Button>
                    {dismissButton(m)}
                  </Td>
                </TRow>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </>
  );
}

/** Multiples of the input price; blank uses the built-in rate, shown when the row has one. */
function cacheHint(builtinRate: number | undefined): string {
  return builtinRate === undefined ? 'Blank: built-in rate' : `Blank: ${builtinRate}×`;
}

/** Where a hint came from, as the form names it. */
function hintSourceName(hint: Pick<PriceHint, 'source' | 'url'>, provider: string): string {
  if (hint.source === 'provider') {
    return `${provider}'s model listing`;
  }
  try {
    return hint.url ? `the price list at ${new URL(hint.url).host}` : 'the price list';
  } catch {
    return 'the price list';
  }
}

/// What the Add form found published for the spec being added: the hint it
/// prefilled from, any other source's price with a "Use", and a source that
/// could not be read. A prefilled price is still the admin's to check.
function PriceHintPanel({
  applied,
  loading,
  onUse,
  provider,
  result,
}: {
  applied: PriceHint | null;
  loading: boolean;
  onUse: (hint: PriceHint) => void;
  provider: string;
  result: PriceHintResult | undefined;
}) {
  if (loading) {
    return <p className="text-xs text-paper-500">Looking up published prices…</p>;
  }
  if (!result) {
    return null;
  }
  const others = result.hints.filter((h) => h !== applied);
  return (
    <div className="space-y-1 text-xs text-paper-500">
      {applied && (
        <Alert announce={false} variant="info">
          Prices prefilled from {hintSourceName(applied, provider)} (
          <span className="font-mono">{applied.matchedId}</span>). Check them against the provider's
          pricing page before saving.
        </Alert>
      )}
      {others.map((h) => (
        <div className="flex items-center justify-between gap-2" key={h.source}>
          <span>
            {hintSourceName(h, provider)}: {usd(h.inputUsdPerMTok)} / {usd(h.outputUsdPerMTok)} per
            MTok
          </span>
          <Button onClick={() => onUse(h)} size="sm" variant="ghost">
            Use
          </Button>
        </div>
      ))}
      {result.hints.length === 0 && <p>No published price found for this model.</p>}
      {result.unavailable.map((u) => (
        <p key={u.source}>
          Could not read {hintSourceName(u, provider)}: {u.reason}
        </p>
      ))}
    </div>
  );
}

function EntryModal({
  existing,
  initial,
  onClose,
}: {
  existing: ModelCatalogEntry | null;
  initial: NewEntryDraft | null;
  onClose: () => void;
}) {
  const [provider, setProvider] = useState(initial?.provider ?? '');
  const [modelId, setModelId] = useState(initial?.modelId ?? '');
  const [kind, setKind] = useState<ModelKind>(existing?.kind ?? initial?.kind ?? 'CHAT');
  const [status, setStatus] = useState<ModelStatus>(existing?.status ?? 'ACTIVE');
  const [input, setInput] = useState(String(existing?.inputUsdPerMTok ?? ''));
  const [output, setOutput] = useState(String(existing?.outputUsdPerMTok ?? ''));
  const [displayName, setDisplayName] = useState(
    existing?.displayName ?? initial?.displayName ?? ''
  );
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const [family, setFamily] = useState(existing?.family ?? '');
  const [familyError, setFamilyError] = useState<string | null>(null);
  const [cacheRead, setCacheRead] = useState(String(existing?.cacheReadMultiplier ?? ''));
  const [cacheWrite5m, setCacheWrite5m] = useState(String(existing?.cacheWrite5mMultiplier ?? ''));
  const [cacheWrite1h, setCacheWrite1h] = useState(String(existing?.cacheWrite1hMultiplier ?? ''));
  const { error, saving, submit } = useIntegrationConfigForm();
  const create = useCreateCatalogEntry();
  const update = useUpdateCatalogEntry();

  // Published prices for the spec being added, looked up once typing settles.
  const [hintSpec, setHintSpec] = useState({
    modelId: initial?.modelId ?? '',
    provider: initial?.provider ?? '',
  });
  useEffect(() => {
    if (existing) {
      return;
    }
    const timer = setTimeout(
      () => setHintSpec({ modelId: modelId.trim(), provider: provider.trim() }),
      500
    );
    return () => clearTimeout(timer);
  }, [existing, modelId, provider]);
  const hints = usePriceHints(hintSpec.provider, hintSpec.modelId, !existing);
  const [applied, setApplied] = useState<PriceHint | null>(null);
  const [seenHints, setSeenHints] = useState<PriceHintResult | undefined>(undefined);

  const fill = (hint: PriceHint | null) => {
    const text = (n: number | undefined) => (n === undefined ? '' : String(n));
    setInput(text(hint?.inputUsdPerMTok));
    setOutput(text(hint?.outputUsdPerMTok));
    setCacheRead(text(hint?.cacheReadMultiplier));
    setCacheWrite5m(text(hint?.cacheWrite5mMultiplier));
    setCacheWrite1h(text(hint?.cacheWrite1hMultiplier));
    setApplied(hint);
  };
  // A new answer prefills only prices nobody has typed: blank ones, or the ones
  // the previous answer filled and the admin left alone.
  if (hints.data && hints.data !== seenHints) {
    setSeenHints(hints.data);
    const untouched =
      (input === '' && output === '') ||
      (applied !== null &&
        input === String(applied.inputUsdPerMTok) &&
        output === String(applied.outputUsdPerMTok));
    if (untouched) {
      fill(hints.data.hints[0] ?? null);
    }
  }
  // Once the admin types over a prefilled price, it is no longer the hint's.
  const prefilled =
    applied &&
    input === String(applied.inputUsdPerMTok) &&
    output === String(applied.outputUsdPerMTok)
      ? applied
      : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedFamily = parseModelFamily(family);
    if (!parsedFamily.ok) {
      setFamilyError(parsedFamily.error);
      return;
    }
    setFamilyError(null);
    // Blank clears the override, so the built-in rate for the provider applies.
    const multiplier = (v: string) => (v.trim() === '' ? null : Number(v));
    const body: CatalogEntryInput = {
      cacheReadMultiplier: multiplier(cacheRead),
      cacheWrite1hMultiplier: multiplier(cacheWrite1h),
      cacheWrite5mMultiplier: multiplier(cacheWrite5m),
      displayName: displayName.trim() || null,
      family: parsedFamily.family,
      inputUsdPerMTok: Number(input),
      kind,
      notes: notes.trim() || null,
      outputUsdPerMTok: Number(output),
      status,
    };
    void submit(async () => {
      if (existing) {
        await update.mutateAsync({ id: existing.id, ...body });
      } else {
        await create.mutateAsync({ ...body, modelId: modelId.trim(), provider: provider.trim() });
      }
      onClose();
    });
  };

  return (
    <Modal
      onClose={onClose}
      open
      subtitle={
        existing?.isBuiltIn && !existing.isCustomized
          ? 'Saving marks this built-in model customized: startup will keep your values until you reset it.'
          : undefined
      }
      title={existing ? `Edit ${entrySpec(existing)}` : 'Add model'}
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        {!existing && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              className="font-mono text-xs"
              id="catalogProvider"
              label="Provider"
              onChange={(e) => setProvider(e.target.value)}
              placeholder="openai / ollama / openrouter"
              required
              value={provider}
            />
            <Input
              className="font-mono text-xs"
              id="catalogModelId"
              label="Model id"
              onChange={(e) => setModelId(e.target.value)}
              placeholder="gpt-5.5"
              required
              value={modelId}
            />
          </div>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Input
            hint="USD per million tokens. 0 and 0 marks a free model."
            id="catalogInput"
            label="Input price"
            min={0}
            onChange={(e) => setInput(e.target.value)}
            required
            step="any"
            type="number"
            value={input}
          />
          <Input
            hint={kind === 'EMBEDDING' ? 'Embedding models bill input only — use 0.' : undefined}
            id="catalogOutput"
            label="Output price"
            min={0}
            onChange={(e) => setOutput(e.target.value)}
            required
            step="any"
            type="number"
            value={output}
          />
        </div>
        {!existing && (
          <PriceHintPanel
            applied={prefilled}
            loading={hints.isFetching}
            onUse={fill}
            provider={hintSpec.provider}
            result={hints.data}
          />
        )}
        <div className="grid grid-cols-3 gap-4">
          <Input
            hint={cacheHint(existing?.cacheDefaults?.cacheReadMultiplier)}
            id="catalogCacheRead"
            label="Cache read ×"
            min={0}
            onChange={(e) => setCacheRead(e.target.value)}
            step="any"
            type="number"
            value={cacheRead}
          />
          <Input
            hint={cacheHint(existing?.cacheDefaults?.cacheWrite5mMultiplier)}
            id="catalogCacheWrite5m"
            label="Cache write (5 min) ×"
            min={0}
            onChange={(e) => setCacheWrite5m(e.target.value)}
            step="any"
            type="number"
            value={cacheWrite5m}
          />
          <Input
            hint={cacheHint(existing?.cacheDefaults?.cacheWrite1hMultiplier)}
            id="catalogCacheWrite1h"
            label="Cache write (1 h) ×"
            min={0}
            onChange={(e) => setCacheWrite1h(e.target.value)}
            step="any"
            type="number"
            value={cacheWrite1h}
          />
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Select
            id="catalogKind"
            label="Kind"
            onChange={(v) => setKind(v as ModelKind)}
            options={[
              { label: 'Chat', value: 'CHAT' },
              { label: 'Embedding', value: 'EMBEDDING' },
            ]}
            value={kind}
          />
          <Select
            hint="Retired models leave the pickers but stay priced for pinned agents."
            id="catalogStatus"
            label="Status"
            onChange={(v) => setStatus(v as ModelStatus)}
            options={[
              { label: 'Active', value: 'ACTIVE' },
              { label: 'Deprecated', value: 'DEPRECATED' },
              { label: 'Retired', value: 'RETIRED' },
            ]}
            value={status}
          />
        </div>
        <Input
          id="catalogDisplayName"
          label="Display name (optional)"
          onChange={(e) => setDisplayName(e.target.value)}
          value={displayName}
        />
        <Input
          error={familyError ?? undefined}
          hint="Lowercase, such as claude or gpt. Blank lets the provider and model id decide. Used to flag a review whose reviewer and worker share a family."
          id="catalogFamily"
          label="Family (optional)"
          onChange={(e) => {
            setFamily(e.target.value);
            setFamilyError(null);
          }}
          value={family}
        />
        <Input
          hint="Pricing caveats, such as an introductory rate or a long-context surcharge."
          id="catalogNotes"
          label="Notes (optional)"
          onChange={(e) => setNotes(e.target.value)}
          value={notes}
        />
        {error && <Alert>{error}</Alert>}
        <ModalFooter
          isPending={saving}
          onCancel={onClose}
          pendingLabel="Saving…"
          submitLabel={existing ? 'Save changes' : 'Add model'}
        />
      </form>
    </Modal>
  );
}
