import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Keyboard-focus ring shared by every interactive primitive (buttons, nav links,
 * tabs, switches). `focus-visible` only, so a mouse click leaves no ring.
 *
 * An outline, not a `ring-*` box-shadow: a ring's offset is a second shadow
 * painted in one fixed colour, which reads as a dark halo on every surface but
 * the one it names. An outline's offset is a real gap, so whatever the control
 * sits on shows through. `outline-solid` is needed because `outline-none` sets
 * the style to none.
 */
export const FOCUS_RING =
  'outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-accent-400';

/**
 * Focus indicator for text-entry fields (Input, Textarea, SearchInput, Select, Combobox).
 * A solid 2px full-alpha accent outline drawn on the field's own edge (offset 0, so it
 * replaces the 1px border change rather than floating beside it). The old 20%-alpha ring
 * was close to invisible on ink surfaces; this clears WCAG 1.4.11 in both themes.
 * `FIELD_FOCUS_DATA` is the same indicator keyed on React Aria's state attributes, for the
 * dropdown triggers that do not take a native `:focus-visible`.
 */
export const FIELD_FOCUS =
  'outline-none focus-visible:border-accent-400 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-0 focus-visible:outline-accent-400';

export const FIELD_FOCUS_DATA =
  'data-[focused]:border-accent-400 data-[focused]:outline-2 data-[focused]:outline-solid data-[focused]:outline-offset-0 data-[focused]:outline-accent-400 data-[focus-within]:border-accent-400 data-[focus-within]:outline-2 data-[focus-within]:outline-solid data-[focus-within]:outline-offset-0 data-[focus-within]:outline-accent-400';

/**
 * Minimum hit area on a touch screen. The root font is 14px, so the rem-based control
 * heights land at 28-35px, and Tailwind's `min-h-11` would be only 38.5px at this root, so these
 * use an absolute 44px floor on a coarse pointer
 * (WCAG 2.5.5 / platform guidance) without changing the desktop look. Pair with
 * `COARSE_TARGET_W` when the control is square.
 */
export const COARSE_TARGET = 'pointer-coarse:min-h-[44px]';
export const COARSE_TARGET_W = 'pointer-coarse:min-w-[44px]';

/**
 * A secondary action repeated on every row of a list ("Diagnostics ›"): hidden
 * until its row (the nearest `group`) is hovered or holds keyboard focus, and
 * always shown where there is no hover (touch). Opacity, not `hidden`/`invisible`,
 * so the action stays in the tab order — tabbing onto it is what reveals it.
 */
export const ROW_ACTION =
  'opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100';

/**
 * Whether the reader asked for less motion. The global CSS override stops CSS animations but
 * cannot reach `scrollTo({ behavior: 'smooth' })`, so scripted scrolls ask here.
 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** `behavior` for a scripted scroll: smooth, unless the reader prefers reduced motion. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

/** A plain JSON-style object — not null, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── Locale-sensitive display helpers ────────────────────────────────────────
//
// Every formatter below passes `undefined` as the locale so the reader's own
// browser preference decides date order, decimal separators, and unit names.
// Pinning a locale here is what made a non-US reader see US-ordered dates from
// `formatDate` next to browser-ordered ones from the bare `toLocaleString()`
// calls elsewhere in the app.
//
// These are safe to resolve at render time: every caller is a client component
// whose data arrives from TanStack Query after mount, and the app does no SSR
// prefetch, so none of this runs on the server where the locale would differ.
//
// `Intl` objects are expensive to construct and these run once per row in long
// tables, so each is built lazily and reused.
function lazy<T>(make: () => T): () => T {
  let value: T | undefined;
  return () => {
    value ??= make();
    return value;
  };
}

const DATE_PARTS: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  month: 'short',
};
const shortDate = lazy(() => new Intl.DateTimeFormat(undefined, DATE_PARTS));
const preciseDate = lazy(
  () => new Intl.DateTimeFormat(undefined, { ...DATE_PARTS, second: '2-digit', year: 'numeric' })
);

export function formatDate(date: string | Date, options?: { showSeconds?: boolean }): string {
  const formatter = options?.showSeconds ? preciseDate() : shortDate();
  return formatter.format(new Date(date));
}

// `numeric: 'auto'` yields "now" for the sub-minute case (and "yesterday" for a
// single day) instead of a bare "0s ago"; `narrow` keeps the en output at the
// same width as the hand-rolled "5m ago" it replaces.
const relativeTime = lazy(
  () => new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' })
);

export function formatRelativeTime(date: string | Date): string {
  // Signed so a future timestamp (token expiry, schedule next run, HITL
  // deadline) reads "in 90 days" rather than collapsing to "now".
  const diff = Date.now() - new Date(date).getTime();
  const abs = Math.abs(diff);
  const sign = diff > 0 ? -1 : 1;

  if (abs < 60_000) {
    return relativeTime().format(0, 'second');
  }
  if (abs < 3600_000) {
    return relativeTime().format(sign * Math.floor(abs / 60_000), 'minute');
  }
  if (abs < 86400_000) {
    return relativeTime().format(sign * Math.floor(abs / 3600_000), 'hour');
  }
  return relativeTime().format(sign * Math.floor(abs / 86400_000), 'day');
}

// Costs are denominated in USD (MODEL_PRICES is USD per MTok), so the currency
// is fixed and only its presentation follows the locale.
const usd = lazy(() => new Intl.NumberFormat(undefined, { currency: 'USD', style: 'currency' }));

/** "1 member", "2 members" — regular plurals only. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function formatCost(usdAmount: number | null): string {
  if (usdAmount === null || usdAmount === 0) {
    return '—';
  }
  if (usdAmount < 0.01) {
    return `<${usd().format(0.01)}`;
  }
  return usd().format(usdAmount);
}

/** A computed total that is known: zero is a real `$0.00` here, where `formatCost`
 *  reads zero as "no cost recorded". */
export function formatTotalCost(usdAmount: number): string {
  return usdAmount === 0 ? usd().format(0) : formatCost(usdAmount);
}

/** An exact amount stored in USD cents — budget caps and spend, where `$0.00`
 *  is a real figure. `formatCost` instead renders zero as "—" ("no cost
 *  recorded") and is for computed model costs. */
export function formatCents(cents: number): string {
  return usd().format(cents / 100);
}

const compact = lazy(
  () => new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, notation: 'compact' })
);

export function formatTokens(n: number): string {
  return compact().format(n);
}

const grouped = lazy(() => new Intl.NumberFormat(undefined));

/** Exact integer with locale digit grouping — for tooltips where the compact
 *  `formatTokens` form would lose precision. */
export function formatCount(n: number): string {
  return grouped().format(n);
}

const durationUnit = (unit: 'second' | 'minute' | 'hour', maximumFractionDigits: number) =>
  lazy(
    () =>
      new Intl.NumberFormat(undefined, {
        maximumFractionDigits,
        style: 'unit',
        unit,
        unitDisplay: 'narrow',
      })
  );
const seconds = durationUnit('second', 0);
const minutes = durationUnit('minute', 1);
const hours = durationUnit('hour', 2);

/** `m:ss` playback position for the run scrubber — a clock, not a duration label,
 *  so it deliberately does not go through `formatDuration`. */
export function formatClock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) {
    return '—';
  }
  if (ms < 60_000) {
    return seconds().format(ms / 1000);
  }
  if (ms < 3_600_000) {
    return minutes().format(ms / 60_000);
  }
  return hours().format(ms / 3_600_000);
}

// `style: 'percent'` scales by 100 itself, so the ratio is passed through as-is.
const percent = lazy(
  () =>
    new Intl.NumberFormat(undefined, {
      maximumFractionDigits: 1,
      minimumFractionDigits: 1,
      style: 'percent',
    })
);

/** Traffic-light colour for a 0–1 quality score (eval means, review signals). */
export function scoreColor(value: number): string {
  if (value >= 0.9) {
    return 'var(--color-success-400)';
  }
  if (value >= 0.5) {
    return 'var(--color-warning-400)';
  }
  return 'var(--color-danger-400)';
}

export function formatPercent(p: number | null): string {
  if (p === null) {
    return '—';
  }
  return percent().format(p);
}

// ── Status palette ──────────────────────────────────────────────────────────
// `StatusBadge` draws a status as a coloured dot beside its name. The dot is the
// only coloured part, and only status colours appear here: the accent (violet) is
// reserved for the primary action, the current selection and focus, so in-flight
// work is blue like every other running state.
type StatusMeta = {
  /** Background colour for the status dot */
  dotClass: string;
  /** Replaces the status name as the visible text, for a status whose name alone says too little. */
  label?: string;
  /** If true, dot pulses to indicate an in-flight workflow */
  live?: boolean;
};

const SUCCESS: StatusMeta = { dotClass: 'bg-success-400' };
const INFO_LIVE: StatusMeta = { dotClass: 'bg-info-400', live: true };
const WARNING: StatusMeta = { dotClass: 'bg-warning-400' };
const DANGER: StatusMeta = { dotClass: 'bg-danger-400' };
const ACCENT2: StatusMeta = { dotClass: 'bg-accent2-400' };
const NEUTRAL: StatusMeta = { dotClass: 'bg-paper-600' };

export const STATUS_META: Record<string, StatusMeta> = {
  // ── WorkflowTemplateStatus ──
  ACTIVE: SUCCESS,
  ARCHIVED: NEUTRAL,
  // ── ActiveWorkflow.currentStatus ──
  AWAITING_CI: WARNING,
  AWAITING_HUMAN_MERGE: { ...WARNING, live: true },
  // ── WorkflowRunStatus ──
  CANCELLED: NEUTRAL,
  COMPLETED: SUCCESS,
  DRAFT: WARNING,
  FAILED: DANGER,
  IMPLEMENTING: INFO_LIVE,
  IN_REVIEW: ACCENT2,
  // ── Display-only: a SUCCESS run that ended at a rejected approval (`displayRunStatus`) ──
  NOT_WRITTEN: { ...WARNING, label: 'not written' },
  // ── WorkflowStepRecordStatus ──
  PASSED: SUCCESS,
  PENDING: WARNING,
  RUNNING: INFO_LIVE,
  SKIPPED: NEUTRAL,
  // ── Orchestration and child statuses ──
  STARTING: { ...INFO_LIVE, label: 'starting' },
  SUCCESS: SUCCESS,
  TIMED_OUT: DANGER,
  UNKNOWN: NEUTRAL,
  VALIDATING_CONTEXT: INFO_LIVE,
  WAITING: { ...WARNING, label: 'waiting for input' },
};
