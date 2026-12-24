import type { ParsedXlnInvoice } from '$lib/utils/xlnInvoice';
import { isFullEntityId } from '../../../frontend/src/lib/components/Entity/workspace/entity-panel-options';
import { normalizeXlnHandle, type HandleResolution } from '../runtime/handles';

/** Only a hub or a direct Account with the person can be the first hop. Without one no smaller amount helps. */
export const needsHub = (
  accounts: readonly { counterpartyId: string; isHub: boolean; disputed: boolean }[],
  target: string,
): boolean => !accounts.some(account =>
  !account.disputed && (account.isHub || !target || account.counterpartyId === target));

/** Names are discovery hints, never the identity of a picked recipient. */
export function resolvePayRecipient(
  text: string,
  pickedEntityId: string | null,
  known: readonly { entityId: string; label: string }[],
  resolvedHandle?: HandleResolution | null,
): { target: string; ambiguous: boolean } {
  if (pickedEntityId) return { target: pickedEntityId.toLowerCase(), ambiguous: false };
  const trimmed = text.trim();
  const query = trimmed.toLowerCase();
  if (isFullEntityId(query)) return { target: query, ambiguous: false };
  const handle = !query.startsWith('0x') ? normalizeXlnHandle(trimmed) : null;
  if (handle) {
    // `resolveXlnHandle` asks the signed directory before gossip. Until it answers for this exact
    // handle there is no recipient: a gossip name alone could be an impostor the directory corrects.
    if (resolvedHandle?.handle !== handle) return { target: '', ambiguous: false };
    return { target: resolvedHandle.entityId, ambiguous: resolvedHandle.ambiguous };
  }
  const matches = new Set(
    known.filter(entry => query && entry.label.toLowerCase() === query).map(entry => entry.entityId),
  );
  const [onlyMatch] = matches;
  return { target: matches.size === 1 && onlyMatch ? onlyMatch : '', ambiguous: matches.size > 1 };
}

/** Validate at apply/send boundaries; note formatting must remain safe during render. */
export function assertInvoiceJurisdiction(invoice: ParsedXlnInvoice, accepted: readonly string[]): void {
  if (invoice.jurisdictionId && !accepted.includes(invoice.jurisdictionId)) {
    throw new Error('This payment link is for a different network. Switch networks, or ask for a link on yours.');
  }
}

/** Keep the PaymentPanel invoice attribution and note-lock semantics. */
export function invoiceNote(invoice: ParsedXlnInvoice): { description: string; locked: boolean } {
  const parts: string[] = [];
  if (invoice.description) parts.push(invoice.description);
  if (invoice.recipientUserId) parts.push(`uid:${invoice.recipientUserId}`);
  return {
    description: parts.join(' | '),
    locked: invoice.noteLocked || Boolean(invoice.description) || Boolean(invoice.recipientUserId),
  };
}
