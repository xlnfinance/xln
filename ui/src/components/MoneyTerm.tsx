import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MONEY_WORDS, moneyMeaning, type MoneyWord, type OtherSide } from './money-words';
import './money-term.css';

/** The name of a part of a balance. The pointer, the focus or a tap on it shows what it means. */
export function MoneyTerm({ word, other }: { word: MoneyWord; other?: OtherSide | undefined }) {
  return <MoneyHint label={MONEY_WORDS[word]} text={moneyMeaning(word, other)} />;
}

export function MoneyHint({ label, text }: { label: string; text: string }) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onPress = (event: PointerEvent) => { if (!button.current?.contains(event.target as Node)) close(); };
    // Escape closes the explanation and not the sheet behind it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener('pointerdown', onPress, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPress, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  return (
    <>
      <button ref={button} type="button" className="money-term" aria-describedby={open ? id : undefined}
        onPointerEnter={event => { if (event.pointerType === 'mouse') setOpen(true); }}
        onPointerLeave={event => { if (event.pointerType === 'mouse') setOpen(false); }}
        onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setOpen(true); }}
        onBlur={() => setOpen(false)}
        // A finger has no pointer over the word and no focus on some phones: the press itself opens it.
        onClick={() => setOpen(true)}>
        {label}
      </button>
      {open ? createPortal(<Meaning id={id} at={button} text={text} />, document.body) : null}
    </>
  );
}

function Meaning({ id, at, text }: { id: string; at: { current: HTMLElement | null }; text: string }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // The top layer: above a sheet, and never cut by a table or a card.
    box.current?.showPopover();
    const place = () => {
      const node = box.current;
      const word = at.current?.getBoundingClientRect();
      if (!node || !word) return;
      // Below the word: what stands over it names the Account that the text is about.
      const below = word.bottom + 8;
      const { width, height } = node.getBoundingClientRect();
      node.style.left = `${Math.max(12, Math.min(word.left, window.innerWidth - width - 12))}px`;
      node.style.top = `${below + height + 12 <= window.innerHeight ? below : Math.max(12, word.top - height - 8)}px`;
    };
    place();
    // The browser scrolls to a word that gets the focus, and the explanation follows it.
    window.addEventListener('scroll', place, true);
    return () => window.removeEventListener('scroll', place, true);
  }, [at, text]);
  return <div ref={box} id={id} role="tooltip" popover="manual" className="money-meaning">{text}</div>;
}
