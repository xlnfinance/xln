const MAX_NOTE_LENGTH = 200;
const TAG = /(?:^| \| )uid:([A-Za-z0-9_-]{1,96})$/;

/**
 * The customer that a payment names, or null. One rule for every rail: the tag is locked at the end, as wallets write
 * it for an invoice, and the note before it names nobody else. Money with any other note waits for the operator,
 * because to pick one of two names is to guess an owner.
 */
export function customerOf(description: string): string | null {
  const match = TAG.exec(description);
  if (!match?.[1]) return null;
  const note = description.slice(0, match.index);
  const doubtful = note.length > MAX_NOTE_LENGTH || note.trim() !== note || /(?:^|[ |])uid:|[\r\n\t]|  /i.test(note);
  return doubtful ? null : match[1];
}
