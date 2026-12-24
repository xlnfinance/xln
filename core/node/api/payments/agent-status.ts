import type { Store } from 'mppx';
import type {
  RuntimeAdapter,
  RuntimeAdapterFrameReceiptResponse,
  RuntimeAdapterFrameReceipt,
} from '../runtime-adapter/types';
import { assertAgentPaymentRuntime, prepareAgentPayment, sendAgentPayment } from './agent';
import {
  agentPaymentAmount,
  agentPaymentReference,
  decodePreparedAgentPayment,
  type PreparedAgentPayment,
  type StoredAgentIntent,
} from './agent-intent';

/** Local committed evidence, not a transferable payment proof or a guarantee of collateral recovery. */
export type AgentPaymentStatus = {
  status: 'unresolved' | 'in_flight' | 'settled' | 'failed';
  scannedThroughHeight: number;
  hashlock?: string;
  senderAmount?: string;
  terminalHeight?: number;
  reason?: string;
};

export const applyAgentPaymentReceipts = (
  payment: PreparedAgentPayment,
  result: AgentPaymentStatus,
  receipts: RuntimeAdapterFrameReceipt[],
): void => {
  for (const frame of receipts)
    for (const log of frame.logs) {
      const data = log.data;
      if (!data || (log.entityId ?? data['entityId']) !== payment.entityId) continue;
      if (log.message === 'HtlcInitiated' && data['description'] === agentPaymentReference(payment)) {
        if (result.hashlock) throw new Error('AGENT_PAYMENT_REFERENCE_REUSED');
        if (
          data['toEntity'] !== payment.targetEntityId ||
          data['tokenId'] !== payment.tokenId ||
          data['amount'] !== payment.amount ||
          typeof data['hashlock'] !== 'string' ||
          !/^0x[\da-f]{64}$/.test(data['hashlock'])
        ) {
          throw new Error('AGENT_PAYMENT_RECEIPT_MISMATCH');
        }
        const actualDebit = agentPaymentAmount(data['senderAmount']);
        if (BigInt(actualDebit) < BigInt(payment.amount) || BigInt(actualDebit) > BigInt(payment.senderAmount)) {
          throw new Error('AGENT_PAYMENT_RECEIPT_DEBIT_MISMATCH');
        }
        result.hashlock = data['hashlock'];
        result.senderAmount = actualDebit;
        result.status = 'in_flight';
      } else if (result.hashlock && data['hashlock'] === result.hashlock) {
        if (log.message === 'HtlcFinalized' || log.message === 'HtlcFailed') {
          if (result.terminalHeight !== undefined) throw new Error('AGENT_PAYMENT_TERMINAL_CONFLICT');
          result.status = log.message === 'HtlcFinalized' ? 'settled' : 'failed';
          result.terminalHeight = frame.height;
          if (typeof data['reason'] === 'string') result.reason = data['reason'];
        }
      }
    }
};

/**
 * Explicit history read from the frame of the payment on, or only of the frames after `known`.
 * Missing evidence never authorizes sending a new payment.
 */
export const readAgentPaymentStatus = async (
  adapter: RuntimeAdapter,
  value: unknown,
  known?: AgentPaymentStatus,
): Promise<AgentPaymentStatus> => {
  const payment = decodePreparedAgentPayment(value);
  assertAgentPaymentRuntime(adapter, payment);
  const head = adapter.currentHeight;
  const result: AgentPaymentStatus = known
    ? { ...known }
    : { status: 'unresolved', scannedThroughHeight: payment.fromHeight - 1 };
  for (let fromHeight = result.scannedThroughHeight + 1; fromHeight <= head;) {
    const page = await adapter.read<RuntimeAdapterFrameReceiptResponse>('frame-receipts', {
      fromHeight,
      toHeight: head,
      limit: 500,
      entityId: payment.entityId,
      eventNames: ['HtlcInitiated', 'HtlcFinalized', 'HtlcFailed'],
    });
    assertAgentPaymentRuntime(adapter, payment);
    if (page.toHeight < fromHeight || page.toHeight > head) throw new Error('AGENT_PAYMENT_RECEIPT_GAP');
    applyAgentPaymentReceipts(payment, result, page.receipts);
    result.scannedThroughHeight = page.toHeight;
    fromHeight = page.toHeight + 1;
  }
  return result;
};

/**
 * The attempt that may be paid now. Only the committed refund of the last attempt opens the next one: anything
 * less certain keeps the saved attempt, so one order is never paid twice.
 */
export const openAgentPaymentAttempt = async (
  adapter: RuntimeAdapter,
  intents: Store.AtomicStore<Record<string, StoredAgentIntent>>,
  currency: string,
  last: PreparedAgentPayment,
  maxDebit: string,
): Promise<PreparedAgentPayment> => {
  if ((await readAgentPaymentStatus(adapter, last)).status !== 'failed') return last;
  const next = await prepareAgentPayment(adapter, { ...last, maxDebit }, last.attempt + 1);
  const created: StoredAgentIntent = { currency, payment: next };
  const saved = await intents.update(last.commandId, current =>
    current && current.payment.attempt !== last.attempt
      ? { op: 'noop', result: current }
      : { op: 'set', value: created, result: created },
  );
  return decodePreparedAgentPayment(saved.payment);
};

export type AgentSettlementReceipt = Readonly<{
  status: 'settled';
  commandId: string;
  hashlock: string;
  senderAmount: string;
  terminalHeight: number;
  elapsedMs: number;
}>;

export type SettleAgentPaymentOptions = Readonly<{
  timeoutMs?: number;
  pollIntervalMs?: number;
  errorPrefix?: string;
}>;

const DEFAULT_SETTLE_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 100;

/** Submit an immutable prepared payment intent (unless already committed) and poll its terminal receipt. */
export async function waitForAgentPaymentSettlement(
  adapter: RuntimeAdapter,
  payment: PreparedAgentPayment,
  options: SettleAgentPaymentOptions = {},
): Promise<AgentSettlementReceipt> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const prefix = options.errorPrefix ?? 'AGENT_PAYMENT';
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;

  const toReceipt = (status: AgentPaymentStatus): AgentSettlementReceipt | null => {
    if (status.status === 'settled') {
      if (!status.hashlock || status.terminalHeight === undefined || !status.senderAmount) {
        throw new Error(`${prefix}_SETTLED_RECEIPT_INCOMPLETE`);
      }
      if (BigInt(status.senderAmount) > BigInt(payment.maxDebit)) {
        throw new Error(`${prefix}_DEBIT_CAP_EXCEEDED`);
      }
      return {
        status: 'settled',
        commandId: payment.commandId,
        hashlock: status.hashlock,
        senderAmount: status.senderAmount,
        terminalHeight: status.terminalHeight,
        elapsedMs: Math.max(1, Math.round(performance.now() - startedAt)),
      };
    }
    if (status.status === 'failed') {
      throw new Error(status.reason ? `${prefix}_FAILED:${status.reason}` : `${prefix}_FAILED`);
    }
    return null;
  };

  let status = await readAgentPaymentStatus(adapter, payment);
  const resolved = toReceipt(status);
  if (resolved) return resolved;
  if (status.status === 'unresolved') {
    await sendAgentPayment(adapter, payment);
  }

  while (performance.now() < deadline) {
    status = await readAgentPaymentStatus(adapter, payment, status);
    const receipt = toReceipt(status);
    if (receipt) return receipt;
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
  throw new Error(`${prefix}_UNRESOLVED:retry the same order; do not create a new payment`);
}
