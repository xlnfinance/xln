import type { PaybookEntry } from '../../entity/types';
import { hasNonEmptyString } from '../../support/boundary-guards';

type InboundPayment = PaybookEntry & Required<Pick<PaybookEntry, 'inboundEntity'>>;
type OutboundPayment = PaybookEntry & Required<Pick<PaybookEntry, 'outboundEntity'>>;

type ForwardingPayment = InboundPayment & OutboundPayment;

export type SecretAckPendingPayment = InboundPayment & {
  secret: string;
  secretAckPending: true;
  secretAckStartedAt: number;
  secretAckDeadlineAt: number;
};

export const hasInboundPayment = (entry: PaybookEntry): entry is InboundPayment =>
  hasNonEmptyString(entry.inboundEntity);

const hasOutboundPayment = (entry: PaybookEntry): entry is OutboundPayment =>
  hasNonEmptyString(entry.outboundEntity);

export const isForwardingPayment = (
  entry: PaybookEntry,
): entry is ForwardingPayment => hasInboundPayment(entry) && hasOutboundPayment(entry);

// A self-cycle can retain the inbound ACK fields while its outbound leg is still open.
export const awaitsInboundSecretAck = (entry: PaybookEntry): boolean =>
  entry.secretAckPending === true && !entry.inboundSettled;

export const isSecretAckPendingPayment = (
  entry: PaybookEntry,
): entry is SecretAckPendingPayment => hasInboundPayment(entry)
  && hasNonEmptyString(entry.secret)
  && awaitsInboundSecretAck(entry)
  && typeof entry.secretAckStartedAt === 'number'
  && typeof entry.secretAckDeadlineAt === 'number'
  && Number.isSafeInteger(entry.secretAckStartedAt)
  && Number.isSafeInteger(entry.secretAckDeadlineAt)
  && entry.secretAckDeadlineAt >= entry.secretAckStartedAt;

export const isDisputeReadyPayment = (
  entry: PaybookEntry,
  timestamp: number,
  triggerAt: number,
): entry is SecretAckPendingPayment =>
  isSecretAckPendingPayment(entry) && triggerAt >= entry.secretAckStartedAt && timestamp >= triggerAt;
