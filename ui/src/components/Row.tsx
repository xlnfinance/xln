import type { ReactNode } from 'react';
import { Icon } from './Icons';

/** One line of a list that opens what it names. The whole line is the button, for the pointer and for the keyboard. */
export function Row({
  lead,
  title,
  note,
  value,
  children,
  onOpen,
  testId,
  counterpartyId,
}: {
  lead?: ReactNode;
  title: ReactNode;
  note?: ReactNode;
  value?: ReactNode;
  children?: ReactNode;
  onOpen: () => void;
  testId?: string;
  counterpartyId?: string;
}) {
  return (
    <button type="button" className="row" onClick={onOpen} data-testid={testId} data-counterparty-id={counterpartyId}>
      <span className="rt">
        {lead}
        <span className="tx">
          <span className="t">{title}</span>
          {note ? <span className="s">{note}</span> : null}
        </span>
        {value ? <span className="r">{value}</span> : null}
        <Icon name="chevronRight" size={16} />
      </span>
      {children}
    </button>
  );
}
