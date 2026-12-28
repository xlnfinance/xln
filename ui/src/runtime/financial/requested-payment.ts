import { create } from 'zustand';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';

type Invoice = {
  runtimeId: string;
  entityId: string;
  tokenId: number;
  /** Zero asks for any amount. */
  amount: bigint;
  description: string;
  fromHeight: number;
};

/** The payment that Receive asks for now, and the committed receipt that answered it. */
export const useRequestedPayment = create<{ invoice?: Invoice | undefined; incoming?: PaymentTerminalEvent | undefined }>(() => ({}));

export const answers = (invoice: Invoice, event: PaymentTerminalEvent): boolean =>
  (event.name === 'HtlcReceived' || event.name === 'DirectPaymentReceived') &&
  event.runtimeId === invoice.runtimeId && event.height >= invoice.fromHeight &&
  event.data['entityId'] === invoice.entityId && event.data['toEntity'] === invoice.entityId &&
  typeof event.data['amount'] === 'string' && /^[1-9]\d*$/.test(event.data['amount']) &&
  event.data['tokenId'] === invoice.tokenId && (invoice.amount === 0n || event.data['amount'] === invoice.amount.toString()) &&
  (event.data['description'] ?? '') === invoice.description;

export function observeRequestedPayment(event: PaymentTerminalEvent): void {
  const { invoice, incoming } = useRequestedPayment.getState();
  if (invoice && !incoming && answers(invoice, event)) useRequestedPayment.setState({ incoming: event });
}
