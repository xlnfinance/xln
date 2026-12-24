import { Method, type Receipt } from 'mppx';
import type { RuntimeAdapter, RuntimeAdapterFrameReceiptResponse } from '../runtime-adapter/types';
import { requireXlnMppCurrency, xlnMppCommandId, xlnMppMethod, type XlnMppRequest } from './mpp-method';

type XlnMppServerOptions = { adapter: RuntimeAdapter; recipient: string; currency: string };

const RECEIPT_PAGE = 500;

type ReceiptQuery = Readonly<{ tokenId: number; amount: string; reference: string; hashlock: string }>;

/**
 * Verify only the merchant's own committed receipt. Never trust a payer's success assertion.
 * The newest frames come first: a payment that was just made is found at once, however old its order is.
 */
const findXlnMppReceipt = async (
  { adapter, recipient }: XlnMppServerOptions,
  query: ReceiptQuery,
  oldest: number,
  newest: number,
): Promise<Receipt.Receipt | null> => {
  const runtimeId = adapter.runtimeId;
  for (let toHeight = newest; toHeight >= oldest;) {
    const fromHeight = Math.max(oldest, toHeight - RECEIPT_PAGE + 1);
    const page = await adapter.read<RuntimeAdapterFrameReceiptResponse>('frame-receipts', {
      fromHeight,
      toHeight,
      limit: RECEIPT_PAGE,
      entityId: recipient,
      eventNames: ['HtlcReceived'],
    });
    if (adapter.runtimeId !== runtimeId || page.toHeight !== toHeight) throw new Error('MPP_XLN_RECEIPT_RANGE_INVALID');
    for (const frame of page.receipts)
      for (const log of frame.logs) {
        const data = log.data;
        if (
          log.message === 'HtlcReceived' &&
          data &&
          (log.entityId ?? data['entityId']) === recipient.toLowerCase() &&
          data['hashlock'] === query.hashlock &&
          data['description'] === query.reference &&
          data['tokenId'] === query.tokenId &&
          data['amount'] === query.amount
        ) {
          return {
            method: 'xln',
            status: 'success',
            reference: query.hashlock,
            timestamp: new Date(frame.timestamp).toISOString(),
          };
        }
      }
    toHeight = fromHeight - 1;
  }
  return null;
};

const waitForReceipt = async (
  options: XlnMppServerOptions,
  realm: string,
  request: XlnMppRequest,
  hashlock: string,
) => {
  if (request.recipient.toLowerCase() !== options.recipient.toLowerCase() || request.currency !== options.currency) {
    throw new Error('MPP_XLN_MERCHANT_MISMATCH');
  }
  const query: ReceiptQuery = {
    tokenId: await requireXlnMppCurrency(options.adapter, options.recipient, options.currency),
    amount: request.amount,
    reference: `xln-agent:${xlnMppCommandId(realm, request)}`,
    hashlock,
  };
  // Sender commit precedes the receiver's final ACK commit. Absence during that
  // interval is pending evidence, never permission to charge the order again.
  const deadline = performance.now() + 5_000;
  // Every frame is read once: a false hashlock costs one pass over the history, not one per poll.
  let unread = request.fromHeight;
  do {
    const head = options.adapter.currentHeight;
    const receipt = await findXlnMppReceipt(options, query, unread, head);
    if (receipt) return receipt;
    unread = Math.max(unread, head + 1);
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (performance.now() < deadline);
  throw new Error('MPP_XLN_PAYMENT_NOT_RECEIVED');
};

/** Invoice access is repeatable for the same order; the application owns fulfilment idempotency. */
export const xlnMppServer = (options: XlnMppServerOptions) =>
  Method.toServer(xlnMppMethod, {
    // HMAC proves issuance, not permission for another same-priced order.
    // Bind every invoice field, including its original receipt scan boundary.
    stableBinding: request => request,
    broadcast: ({ credential }) =>
      waitForReceipt(options, credential.challenge.realm, credential.challenge.request, credential.payload.hashlock),
  });
