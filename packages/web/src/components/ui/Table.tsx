'use client';

import {
  createContext,
  type MouseEventHandler,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { cn, FOCUS_RING } from '@/lib/utils';

type Align = 'left' | 'right' | 'center';
const ALIGN: Record<Align, string> = {
  center: 'text-center',
  left: 'text-left',
  right: 'text-right',
};

const StackedContext = createContext(false);

/** Below `sm`, a stacked table turns each body row into a card; see `Table`. */
const STACKED_TABLE =
  'max-sm:[&_thead]:sr-only max-sm:[&_tbody]:block max-sm:[&_thead_tr]:block ' +
  'max-sm:[&_tbody_tr]:mb-3 max-sm:[&_tbody_tr]:block max-sm:[&_tbody_tr]:rounded-md ' +
  'max-sm:[&_tbody_tr]:border max-sm:[&_tbody_tr]:border-ink-600 max-sm:[&_tbody_tr]:px-3 ' +
  'max-sm:[&_tbody_tr]:py-2 max-sm:[&_tbody_tr:last-child]:mb-0 max-sm:block';

/**
 * The table scrolls inside its own wrapper, so a wide table on a narrow screen
 * never widens the page itself.
 *
 * Pass `stacked` for a table with many columns (6+): below the `sm` breakpoint
 * each body row renders as a card instead of scrolling sideways, so a row's
 * actions never sit off-screen. The header row is kept for screen readers only.
 * Tell each `Td` what it is:
 *
 *   <Table stacked>
 *     <THead>...</THead>
 *     <tbody>
 *       <TRow>
 *         <Td primary>{name}</Td>                  // the card title, no label
 *         <Td label="Status">{status}</Td>         // a "Status  value" line
 *         <Td align="right">{actions}</Td>         // unlabelled: full width, left-aligned
 *       </TRow>
 *     </tbody>
 *   </Table>
 *
 * From `sm` up nothing changes, so `label` and `primary` cost nothing on a wide
 * screen. A `Td` without either still renders, as a plain full-width line.
 */
export function Table({
  children,
  className,
  label = 'Scrollable table',
  stacked = false,
}: {
  children: ReactNode;
  className?: string;
  /** Names the scroll region for a screen reader, once the table is wide enough to scroll. */
  label?: string;
  stacked?: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  // A scrolling region the keyboard cannot reach strands anyone who cannot use a pointer, so it
  // becomes a focusable, named region exactly when (and only when) it overflows.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return;
    }
    const measure = () => setOverflows(el.scrollWidth > el.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const table = el.firstElementChild;
    if (table) {
      observer.observe(table);
    }
    return () => observer.disconnect();
  }, []);
  const regionProps = overflows
    ? ({ 'aria-label': label, role: 'region', tabIndex: 0 } as const)
    : {};
  return (
    <StackedContext.Provider value={stacked}>
      <div
        className={cn('w-full overflow-x-auto', overflows && FOCUS_RING)}
        ref={scroller}
        {...regionProps}
      >
        <table className={cn('w-full text-sm', stacked && STACKED_TABLE, className)}>
          {children}
        </table>
      </div>
    </StackedContext.Provider>
  );
}

/** Header row (`<thead><tr>`). `className` carries a row background or text treatment. */
export function THead({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <thead>
      <tr className={cn('border-b border-ink-600', className)}>{children}</tr>
    </thead>
  );
}

/**
 * The header treatments: `plain` (the default; list pages and tables with side
 * padding) and `compact` (dense admin cards that supply their own side padding).
 */
export type ThVariant = 'plain' | 'compact';
const TH_VARIANT: Record<ThVariant, string> = {
  compact: 'py-2 text-xs font-medium text-paper-500',
  plain: 'px-4 py-2.5 text-xs font-medium whitespace-nowrap text-paper-500',
};

export type SortDirection = 'ascending' | 'descending' | 'none';

/**
 * `sort` makes the header sortable: the `<th>` carries `aria-sort` and the
 * label becomes a button that calls `onSort`, with a direction arrow that
 * screen readers skip (the state is already in `aria-sort`).
 *
 * `help` (a `HelpTip`, say) renders beside the label, outside the sort button: a tip is a button
 * itself, and a button inside a button is invalid HTML that breaks hydration.
 */
export function Th({
  align = 'left',
  children,
  className,
  help,
  onSort,
  sort,
  variant = 'plain',
}: {
  align?: Align;
  children?: ReactNode;
  className?: string;
  help?: ReactNode;
  onSort?: () => void;
  sort?: SortDirection;
  variant?: ThVariant;
}) {
  const sortable = sort !== undefined;
  const label = sortable ? (
    <SortButton onSort={onSort} sort={sort}>
      {children}
    </SortButton>
  ) : (
    children
  );
  return (
    <th aria-sort={sort} className={cn(TH_VARIANT[variant], ALIGN[align], className)} scope="col">
      {help ? (
        <span className="inline-flex items-center gap-1">
          {label}
          {help}
        </span>
      ) : (
        label
      )}
    </th>
  );
}

function SortButton({
  children,
  onSort,
  sort,
}: {
  children?: ReactNode;
  onSort?: () => void;
  sort: SortDirection;
}) {
  return (
    <button
      className={cn(
        'inline-flex items-center gap-1 rounded-sm transition-colors hover:text-paper-100',
        FOCUS_RING,
        sort === 'none' ? 'text-paper-500' : 'text-paper-200'
      )}
      onClick={onSort}
      type="button"
    >
      {children}
      <span aria-hidden="true">
        {sort === 'descending' ? ' ↓' : sort === 'ascending' ? ' ↑' : ' ↕'}
      </span>
    </button>
  );
}

/** Body row with the standard divider; `hover` adds the row highlight. */
export function TRow({
  children,
  className,
  hover = false,
  onClick,
}: {
  children: ReactNode;
  className?: string;
  hover?: boolean;
  /** Pointer convenience only (a row-wide click target); keyboard users reach a link inside the row. */
  onClick?: MouseEventHandler<HTMLTableRowElement>;
}) {
  return (
    <tr
      className={cn(
        'border-b border-ink-600 last:border-0',
        hover && 'transition-colors hover:bg-ink-600/35',
        className
      )}
      onClick={onClick}
    >
      {children}
    </tr>
  );
}

/**
 * A full-width body row for a table's loading, empty or error state, so the
 * header stays in place while the body explains itself. Pass a skeleton from
 * `LoadingState.tsx`, `EmptyState` or `Alert` as `children`.
 */
export function TableStatusRow({ children, colSpan }: { children: ReactNode; colSpan: number }) {
  return (
    <tr>
      <td className="px-4 py-2" colSpan={colSpan}>
        {children}
      </td>
    </tr>
  );
}

export function Td({
  align,
  children,
  className,
  colSpan,
  label,
  primary = false,
  title,
}: {
  align?: Align;
  children?: ReactNode;
  className?: string;
  colSpan?: number;
  /** In a `stacked` table below `sm`: the caption shown beside this cell's value. */
  label?: string;
  /** In a `stacked` table below `sm`: this cell is the card's title. */
  primary?: boolean;
  title?: string;
}) {
  const stacked = useContext(StackedContext);
  return (
    <td
      className={cn(
        align && ALIGN[align],
        stacked &&
          cn(
            'max-sm:block max-sm:px-0! max-sm:py-1! max-sm:text-left',
            primary && 'max-sm:text-base max-sm:font-medium',
            label && 'max-sm:flex max-sm:items-baseline max-sm:justify-between max-sm:gap-3'
          ),
        className
      )}
      colSpan={colSpan}
      title={title}
    >
      {stacked && label ? (
        <>
          {/* A real element, not CSS content: Safari drops table semantics on the
              display:block cells, and generated content is not reliably announced. */}
          <span className="hidden shrink-0 text-xs text-paper-500 max-sm:inline">{label}</span>
          <span className="min-w-0 max-sm:flex-1 max-sm:text-right max-sm:*:ml-auto">
            {children}
          </span>
        </>
      ) : (
        children
      )}
    </td>
  );
}
