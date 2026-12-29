import { Fragment, memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from './Icons';

export type Choice<Id extends string | number> = {
  id: Id;
  mark: ReactNode;
  name: string;
  /** Under the name: what it is, for example the full name of a token. */
  note?: string | undefined;
  /** After the note: what is read only for the rows that are drawn. The search does not see it. */
  noteTail?: ReactNode;
  /** At the right: the one figure that helps to choose, for example the balance. */
  fact?: ReactNode;
  /** Rows of one group stand together under its heading. */
  group?: { id: string; name: string; mark: ReactNode } | undefined;
  /** It belongs to the row above. */
  nested?: boolean | undefined;
  /** What the pointer shows, for example the whole id. */
  title?: string | undefined;
  /** The search finds the row by these words too: an address, an Entity id. */
  find?: string | undefined;
  /** Why it cannot be chosen now. The row stays in the list and says so. */
  refused?: string | undefined;
  /** What else a test or a script reads on the row. */
  data?: Readonly<Record<`data-${string}`, string | undefined>> | undefined;
};

/** Every word must occur somewhere. The name that begins with the query comes first, then names with every word. */
export function matching<Id extends string | number>(choices: readonly Choice<Id>[], query: string): readonly Choice<Id>[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return choices;
  const within = (text: string): boolean => words.every(word => text.toLowerCase().includes(word));
  const rank = ({ name }: Choice<Id>): number => name.toLowerCase().startsWith(words.join(' ')) ? 0 : within(name) ? 1 : 2;
  const found = choices
    .filter(choice => within(`${choice.name} ${choice.note ?? ''} ${choice.find ?? ''} ${choice.group?.name ?? ''} ${choice.id}`))
    .sort((left, right) => rank(left) - rank(right));
  // The group with the closest row comes first, and no group is torn apart.
  const places = new Map<string, number>();
  for (const { group } of found) if (!places.has(group?.id ?? '')) places.set(group?.id ?? '', places.size);
  const place = ({ group }: Choice<Id>): number => places.get(group?.id ?? '') ?? 0;
  return places.size > 1 ? found.sort((left, right) => place(left) - place(right)) : found;
}

/** Memoized: a step of the arrow keys draws two rows again, not hundreds. */
const Option = memo(function Option({ choice, domId, index, count, chosen, active, testId }: {
  choice: Choice<string | number>;
  domId: string;
  index: number;
  /** All rows, also the ones that are not drawn yet. */
  count: number;
  chosen: boolean;
  active: boolean;
  testId: string | undefined;
}) {
  const under = choice.refused ?? choice.note;
  return (
    <div
      id={domId}
      role="option"
      className="picker-row"
      aria-selected={chosen}
      aria-setsize={count}
      aria-posinset={index + 1}
      aria-disabled={choice.refused ? true : undefined}
      data-active={active || undefined}
      data-nested={choice.nested || undefined}
      title={choice.title}
      data-index={index}
      data-value={choice.id}
      data-testid={testId}
      {...choice.data}
    >
      {choice.mark}
      <span className="picker-text">
        <span className="picker-name">{choice.name}</span>
        {under || choice.noteTail ? <span className="picker-note">{under}{under && choice.noteTail ? ' · ' : null}{choice.noteTail}</span> : null}
      </span>
      {choice.fact ? <span className="picker-fact num">{choice.fact}</span> : null}
      <span className="picker-tick">{chosen ? <Icon name="check" size={16} strokeWidth={2.4} /> : null}</span>
    </div>
  );
});

/** More rows than the tallest panel shows. */
const SCREEN_OF_ROWS = 30;

const rowOf = (event: SyntheticEvent): number =>
  Number((event.target as Element).closest<HTMLElement>('[data-index]')?.dataset['index'] ?? -1);

/**
 * The one control that chooses a hub, an Account, a token, a network or a member from a list.
 *
 * The panel is a native popover: the browser draws it above every card, sheet and bar, closes it on Escape or on a press
 * outside, and gives the focus back to the button.
 */
export function Picker<Id extends string | number>({
  label, choices, value, values, onChange, onOpenChange, testId, optionTestId = testId && `${testId}-option`,
  compact = false, wide = false, wrapNames = false, chip, face, className, disabled = false, placeholder = 'Choose', searchPlaceholder = 'Search by name or address', empty = 'Nothing to choose from yet.', hint, foot,
}: {
  /** What is chosen, for a screen reader and for the title of the sheet on a phone. */
  label: string;
  choices: readonly Choice<Id>[];
  value: Id | null;
  /**
   * Given, the list takes several choices: a press marks or unmarks a row and the list stays open. `onChange` names the
   * row that was pressed, and `value` is not used.
   */
  values?: ReadonlySet<Id> | undefined;
  onChange: (id: Id) => void;
  /** For rows that are read only while a person looks at them. */
  onOpenChange?: (open: boolean) => void;
  testId?: string | undefined;
  optionTestId?: string | undefined;
  /** Beside an amount: only the mark and the name. */
  compact?: boolean;
  /** Rows that say more than a name need more than the width of the button. */
  wide?: boolean;
  /** Show full untruncated monospace names (e.g. database and store identifiers). */
  wrapNames?: boolean;
  /** Beside the name of a compact one, for example its network. */
  chip?: string | undefined;
  /** A title in place of the chosen row, with its own look. Such a button always opens the list. */
  face?: ReactNode;
  className?: string;
  disabled?: boolean;
  placeholder?: string;
  searchPlaceholder?: string | undefined;
  empty?: string;
  /** What the figures of the rows mean. It stands under the list. */
  hint?: string;
  /** What else belongs to the chosen one. It stands under the list. */
  foot?: ((close: () => void) => ReactNode) | undefined;
}) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => matching(choices, query), [choices, query]);
  const groups = useMemo(() => {
    const found: Array<{ head: Choice<Id>['group']; from: number; rows: Choice<Id>[] }> = [];
    rows.forEach((choice, index) => {
      const last = found[found.length - 1];
      if (last && last.head?.id === choice.group?.id) last.rows.push(choice);
      else found.push({ head: choice.group, from: index, rows: [choice] });
    });
    return found;
  }, [rows]);
  // A list of a thousand opens as fast as one of ten: only what can be seen is drawn, and scrolling draws more.
  const [reached, setReached] = useState(0);
  const drawn = Math.max(reached, active) + SCREEN_OF_ROWS;
  const isChosen = (id: Id): boolean => values ? values.has(id) : id === value;
  const marked = choices.filter(choice => isChosen(choice.id));
  const chosen = marked[0];
  const chosenName = marked.map(choice => choice.name).join(', ') || undefined;
  const optionId = (index: number): string => `${uid}-${index}`;
  const close = (): void => panel.current?.hidePopover();

  /** Under its field, or above it where there is more room, and always inside the window. A phone makes it a sheet. */
  const place = (): void => {
    const at = (button.current?.closest(compact ? 'button' : '.field') ?? button.current)?.getBoundingClientRect();
    if (!at || !panel.current) return;
    const { innerWidth, innerHeight, visualViewport } = window;
    const seen = visualViewport ? visualViewport.height + visualViewport.offsetTop : innerHeight;
    const inRail = Boolean(button.current?.closest('.ledger-mast'));
    const width = Math.min(innerWidth - 24, Math.max(at.width, wrapNames ? 640 : wide ? 380 : 312));
    const below = seen - at.bottom - 20;
    const above = at.top - 20;
    const up = !inRail && below < 280 && above > below;
    const left = inRail && innerWidth > 840 && at.right + width + 20 <= innerWidth
      ? at.right + 10
      : Math.max(12, Math.min(compact ? at.right - width : at.left, innerWidth - width - 12));
    const room = Math.min(440, inRail && innerWidth > 840 ? seen - at.top - 20 : up ? above : below);
    const pixels = { left, width, room, top: inRail && innerWidth > 840 ? at.top : at.bottom + 8, bottom: innerHeight - at.top + 8, keyboard: innerHeight - seen, seen };
    for (const [name, size] of Object.entries(pixels)) panel.current.style.setProperty(`--${name}`, `${Math.round(size)}px`);
    panel.current.dataset['up'] = String(up);
  };

  useEffect(() => {
    if (!open) return;
    const { visualViewport } = window;
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    visualViewport?.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      visualViewport?.removeEventListener('resize', place);
    };
  }, [open]);

  // Not when the rows are new: a wallet draws them again every few seconds, also while a person scrolls through them.
  useEffect(() => {
    if (open) document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' });
  }, [open, active, query]);

  const pick = (choice: Choice<Id> | undefined): void => {
    if (!choice || choice.refused) return;
    if (values) return onChange(choice.id);
    close();
    if (choice.id !== value) onChange(choice.id);
  };

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    const last = rows.length - 1;
    if (event.key === 'ArrowDown') setActive(active >= last ? 0 : active + 1);
    else if (event.key === 'ArrowUp') setActive(active <= 0 ? last : active - 1);
    else if ((event.key === 'PageDown' || event.key === 'PageUp') && groups.length > 1) {
      const at = groups.findIndex(group => active < group.from + group.rows.length);
      const next = groups[(at + (event.key === 'PageDown' ? 1 : groups.length - 1)) % groups.length];
      if (next) setActive(next.from);
    }
    else if (event.key === 'Enter') pick(rows[active]);
    else {
      // The focus goes back to the button first, so Tab leads to what stands after it.
      if (event.key === 'Tab' && !foot) close();
      return;
    }
    event.preventDefault();
  };

  const shown = face ?? (
    <>
      {chosen?.mark}
      <span className="picker-name" data-empty={chosen ? undefined : true}>{chosenName ?? placeholder}</span>
      {compact ? chip && <span className="picker-chip">{chip}</span>
        : values ? null : chosen?.fact ? <span className="picker-fact num">{chosen.fact}</span>
        : chosen?.note && <span className="picker-note">{chosen.note}</span>}
    </>
  );
  const shape = {
    className: className ?? `picker${compact ? ' compact' : ''}`,
    'aria-label': `${[chosenName ?? placeholder, chip].filter(Boolean).join(' ')}, ${label}`,
    'data-testid': testId,
    'data-value': values ? marked.map(choice => choice.id).join(' ') : value ?? '',
    'data-wrap-names': wrapNames ? 'true' : undefined,
  };
  // Nothing to choose between: the value is shown, and nothing promises a list.
  if (!face && !foot && !values && (choices.length === 0 || (choices.length === 1 && chosen))) return <div role="group" {...shape}>{shown}</div>;
  return (
    <>
      <button
        ref={button}
        type="button"
        {...shape}
        disabled={disabled}
        popoverTarget={`${uid}-panel`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onKeyDown={event => {
          // A letter opens the list too: the search has the focus before the browser writes the letter.
          const letter = event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey;
          const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp';
          if (arrow) event.preventDefault();
          if ((letter || arrow) && !open) panel.current?.showPopover();
        }}
      >
        {shown}
        <Icon name="chevronDown" size={16} />
      </button>
      <div
        ref={panel}
        id={`${uid}-panel`}
        className="picker-panel"
        data-multiple={values ? true : undefined}
        data-wrap-names={wrapNames ? 'true' : undefined}
        popover="auto"
        onBeforeToggle={event => {
          if (event.newState !== 'open') return;
          // The rows must stand before the panel is shown, else it opens empty and jumps.
          flushSync(() => {
            setQuery('');
            setReached(0);
            setActive(Math.max(0, choices.findIndex(choice => isChosen(choice.id))));
            setOpen(true);
            onOpenChange?.(true);
          });
          place();
        }}
        onToggle={event => {
          if (event.newState !== 'closed') return;
          setOpen(false);
          onOpenChange?.(false);
        }}
      >
        {open ? (
          <>
            <div className="picker-title">{label}</div>
            <div className="picker-search">
              <Icon name="search" size={16} />
              <input
                // The browser moves the focus here in the same moment in which it shows the panel.
                ref={node => { node?.setAttribute('autofocus', ''); }}
                role="combobox"
                aria-expanded="true"
                aria-autocomplete="list"
                aria-controls={`${uid}-list`}
                aria-activedescendant={rows[active] ? optionId(active) : undefined}
                aria-label={`Search: ${label}`}
                placeholder={searchPlaceholder}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                value={query}
                onChange={event => { setQuery(event.target.value); setActive(0); setReached(0); }}
                onKeyDown={onSearchKey}
                data-testid="picker-search"
              />
              <button type="button" className="picker-close" aria-label="Close" onClick={close} data-testid="picker-close">
                <Icon name="close" size={16} />
              </button>
            </div>
            <div
              className="picker-list"
              id={`${uid}-list`}
              role="listbox"
              aria-label={label}
              aria-multiselectable={values ? true : undefined}
              onClick={event => pick(rows[rowOf(event)])}
              onScroll={({ currentTarget: list }) => {
                if (list.scrollTop + 2 * list.clientHeight > list.scrollHeight && drawn < rows.length) setReached(drawn);
              }}
              onPointerMove={event => { const row = rowOf(event); if (row >= 0) setActive(row); }}
            >
              {groups.filter(group => group.from < drawn).map(({ head, from, rows: members }) => {
                const options = members.slice(0, drawn - from).map((choice, place) => (
                  <Option key={choice.id} choice={choice} domId={optionId(from + place)} index={from + place} count={rows.length} chosen={isChosen(choice.id)} active={from + place === active} testId={optionTestId} />
                ));
                if (!head) return <Fragment key="">{options}</Fragment>;
                return (
                  <div key={head.id} role="group" className="picker-group" aria-labelledby={`${uid}-group-${from}`}>
                    <div className="picker-group-head" id={`${uid}-group-${from}`}>{head.mark}{head.name}</div>
                    {options}
                  </div>
                );
              })}
              {rows.length === 0 ? <p className="picker-none" role="status">{query.trim() ? `Nothing found for “${query.trim()}”` : empty}</p> : null}
            </div>
            {hint ? <p className="picker-hint">{hint}</p> : null}
            {foot ? <div className="picker-foot">{foot(close)}</div> : null}
          </>
        ) : null}
      </div>
    </>
  );
}
