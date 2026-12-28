import { createStore } from 'zustand/vanilla';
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

/** Owned by the open Receive form, including while another Entity is on screen. */
export const REQUESTED_PAYMENT = 'receive.request';
export const createRequestedPayment = () =>
  createStore<{ invoice?: Invoice | undefined; incoming?: PaymentTerminalEvent | undefined }>(() => ({}));
export type RequestedPayment = ReturnType<typeof createRequestedPayment>;

/** Returning to the same request keeps the height at which it was first displayed. */
export const sameRequest = (invoice: Invoice | undefined, next: Omit<Invoice, 'fromHeight'> | undefined): boolean =>
  invoice === next || Boolean(invoice && next && invoice.runtimeId === next.runtimeId && invoice.entityId === next.entityId &&
    invoice.tokenId === next.tokenId && invoice.amount === next.amount && invoice.description === next.description);

export const answers = (invoice: Invoice, event: PaymentTerminalEvent): boolean =>
  (event.name === 'HtlcReceived' || event.name === 'DirectPaymentReceived') &&
  event.runtimeId === invoice.runtimeId && event.height >= invoice.fromHeight &&
  event.data['entityId'] === invoice.entityId && event.data['toEntity'] === invoice.entityId &&
  typeof event.data['amount'] === 'string' && /^[1-9]\d*$/.test(event.data['amount']) &&
  event.data['tokenId'] === invoice.tokenId && (invoice.amount === 0n || event.data['amount'] === invoice.amount.toString()) &&
  (event.data['description'] ?? '') === invoice.description;

export function observeRequestedPayment(request: RequestedPayment | undefined, event: PaymentTerminalEvent): void {
  if (!request) return;
  const { invoice, incoming } = request.getState();
  if (invoice && !incoming && answers(invoice, event)) request.setState({ incoming: event });
}
