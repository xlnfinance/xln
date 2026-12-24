import type { RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';

/** Terminal events name adjacent accounts. They do not certify an end recipient. */
export function paymentReceiptFacts(name: string, data: Record<string, unknown>) {
  const sent = name === 'HtlcFinalized';
  const counterparty = String((sent ? data['toEntity'] : data['fromEntity']) ?? '').trim().toLowerCase();
  const token = Number(data['tokenId']);
  const tokenId = data['tokenId'] !== undefined && Number.isSafeInteger(token) && token > 0 ? token : null;
  const rawAmount = String(data['amount'] ?? '');
  const amount = /^\d+$/.test(rawAmount) ? BigInt(rawAmount) : null;
  // The payer's wallet finalizes a payment and the receiver's wallet receives it. Each writes its own time.
  const settledAt = Number(data['finalizedAtMs'] ?? data['receivedAtMs'] ?? 0);
  const settledAtMs = Number.isFinite(settledAt) && settledAt > 0 ? settledAt : null;
  return { sent, counterparty, tokenId, amount, settledAtMs };
}

/** The committed initiation binds the actual recipient to this exact hashlock. */
export function originatedRecipient(events: readonly RuntimeActivityEvent[], entityId: string, hash: string): string | null {
  if (!hash) return null;
  const matches = events.filter(event => event.source === 'runtime_log' && event.rawType === 'HtlcInitiated' &&
    event.direction === 'out' && event.entityId?.toLowerCase() === entityId.toLowerCase() && event.hash?.toLowerCase() === hash.toLowerCase());
  const recipients = new Set(matches.map(event => event.counterpartyId?.toLowerCase()).filter((value): value is string => Boolean(value)));
  if (recipients.size > 1) throw new Error('PAYMENT_RECIPIENT_EVIDENCE_CONFLICT');
  return recipients.values().next().value ?? null;
}

const MAX_CLIENT_SETTLEMENT_MS = 60_000;

/** Canonical adjacent-hop submission key used to bind client-observed latency without ambiguity. */
export function paymentSubmissionKey(
  fromEntity: string,
  toEntity: string,
  tokenId: number | null,
  amount: string,
): string {
  return `${fromEntity.trim().toLowerCase()}|${toEntity.trim().toLowerCase()}|${tokenId ?? ''}|${amount.trim()}`;
}

const positiveFiniteMs = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : null;
};

/** Format off-chain settlement duration for instant PromptPay-style confirmation badges. */
export function formatSettlementDuration(ms: number | null): string | null {
  if (ms === null || typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  const rounded = Math.round(ms);
  if (rounded <= 0) return null;
  if (rounded < 1_000) return `${rounded}ms`;
  if (rounded < 10_000) {
    const hundredths = Math.round(rounded / 10);
    if (hundredths >= 1_000) return `${(hundredths / 100).toFixed(1)}s`;
    return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}s`;
  }
  const tenths = Math.round(rounded / 100);
  return `${Math.floor(tenths / 10)}.${tenths % 10}s`;
}

/** Prefer runtime finalizedInMs/elapsedMs; otherwise use bounded submit->commit delta for matching sent receipts. */
export function resolveSettlementElapsedMs(
  data: Record<string, unknown>,
  submittedAtMs: number | null,
  observedAtMs: number,
  eventName: string,
): number | null {
  if (eventName === 'HtlcFailed') return null;
  const runtimeMs = positiveFiniteMs(data['finalizedInMs']) ?? positiveFiniteMs(data['elapsedMs']);
  if (runtimeMs !== null) return runtimeMs;
  if (eventName !== 'HtlcFinalized' || submittedAtMs === null || typeof submittedAtMs !== 'number' || !Number.isFinite(submittedAtMs)) {
    return null;
  }
  const delta = Math.floor(observedAtMs - submittedAtMs);
  if (delta <= 0 || delta > MAX_CLIENT_SETTLEMENT_MS) return null;
  return delta;
}
