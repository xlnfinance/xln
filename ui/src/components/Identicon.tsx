import { useMemo } from 'react';
import { hashToAvatar } from '@xln/core/presentation/identity-display';
import '../styles/identicon.css';

/** A name inside a line of text, a chosen value in a field, a row of a list, and the title of a page. No other size exists. */
const SIZES = { line: 20, field: 24, row: 32, title: 40 } as const;

/**
 * The picture of a person, a company, a hub, a signer or an own wallet. It is drawn from the id alone, by the function
 * that every xln wallet uses, because anybody can take any name but nobody can take another id.
 * The name stands beside it, so a screen reader passes over it.
 */
export function Identicon({ id, size = 'row' }: { id: string; size?: keyof typeof SIZES }) {
  const src = useMemo(() => hashToAvatar(id), [id]);
  return <img className="identicon" data-size={size} data-identicon={id.toLowerCase()} src={src} alt="" width={SIZES[size]} height={SIZES[size]} />;
}
