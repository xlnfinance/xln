import type { Store } from 'mppx';
import * as mppxClient from 'mppx/client';
import * as mppxServer from 'mppx/server';
import { wrapFetchWithPaymentFromConfig } from '@x402/fetch';
import type { Network } from '@x402/core/types';
import { TOKENS } from '../../../config/constants';
import type { RuntimeAdapterEntityCoreDoc } from '../runtime-adapter/read/context';
import type { RuntimeAdapter } from '../runtime-adapter/types';
import { prepareAgentPayment } from './agent';
import {
  openAgentPaymentAttempt,
  readAgentPaymentStatus,
  waitForAgentPaymentSettlement,
  type AgentPaymentStatus,
  type AgentSettlementReceipt,
} from './agent-status';
import {
  agentPaymentAmount,
  decodePreparedAgentPayment,
  type PreparedAgentPayment,
  type StoredAgentIntent,
} from './agent-intent';
import { xlnMppClient } from './mpp-client';
import { xlnMppMethod, type XlnMppRequest } from './mpp-method';
import { xlnMppServer } from './mpp-server';
import { xlnX402Client, xlnX402Server } from './x402';

export type { StoredAgentIntent } from './agent-intent';

const CURRENCY_CHAIN_RE = /^xln:eip155:([1-9]\d*)\/depository:0x[\da-f]{40}\/token:[1-9]\d*$/;
const ADDRESS_RE = /^0x[\da-fA-F]{40}$/;

const extractEip155Network = (currency: string): Network => {
  const match = CURRENCY_CHAIN_RE.exec(currency);
  if (!match) throw new Error('AGENT_SDK_CURRENCY_INVALID');
  return `eip155:${match[1]}`;
};

/** Build canonical XLN currency identifier bound to chain ID, Depository address, and token ID. */
export const formatXlnCurrency = (
  input: Readonly<{ chainId: number; depositoryAddress: string; tokenId: number }>,
): string => {
  if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0) throw new Error('AGENT_SDK_CHAIN_INVALID');
  if (!ADDRESS_RE.test(input.depositoryAddress)) throw new Error('AGENT_SDK_DEPOSITORY_INVALID');
  if (!Number.isSafeInteger(input.tokenId) || input.tokenId < 1 || input.tokenId > TOKENS.MAX_TOKEN_ID) {
    throw new Error('AGENT_SDK_TOKEN_INVALID');
  }
  return `xln:eip155:${input.chainId}/depository:${input.depositoryAddress.toLowerCase()}/token:${input.tokenId}`;
};

export type AgentPayerOptions = Readonly<{
  adapter: RuntimeAdapter;
  entityId: string;
  signerId: string;
  intents: Store.AtomicStore<Record<string, StoredAgentIntent>>;
}>;

export type PayAgentRequest = Readonly<{
  commandId: string;
  targetEntityId: string;
  tokenId: number;
  amount: string;
  maxDebit: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}>;

export type PaidFetchOptions = Readonly<{
  protocol?: 'mpp' | 'x402';
  realm: string;
  recipient: string;
  currency: string;
  maxDebit: string;
  init?: RequestInit;
  fetchImpl?: typeof fetch;
}>;

/** High-level agent payer facade supporting A2A transfers and paid MPP/x402 API calls on one intent store. */
export function createAgentPayer(options: AgentPayerOptions) {
  const { adapter, entityId, signerId, intents } = options;

  const payAgent = async (request: PayAgentRequest): Promise<AgentSettlementReceipt> => {
    const validatedMaxDebit = agentPaymentAmount(request.maxDebit);
    const core = await adapter.read<RuntimeAdapterEntityCoreDoc>(`entity/${entityId.toLowerCase()}`);
    const domain = core.config.jurisdiction;
    if (!domain || !domain.depositoryAddress) throw new Error('AGENT_SDK_JURISDICTION_REQUIRED');
    const currencyTag = formatXlnCurrency({
      chainId: Number(domain.chainId),
      depositoryAddress: domain.depositoryAddress,
      tokenId: request.tokenId,
    });
    let stored = await intents.get(request.commandId);
    if (!stored) {
      const prepared = await prepareAgentPayment(adapter, {
        commandId: request.commandId,
        entityId,
        signerId,
        targetEntityId: request.targetEntityId,
        tokenId: request.tokenId,
        amount: request.amount,
        maxDebit: validatedMaxDebit,
      });
      const created: StoredAgentIntent = { currency: currencyTag, payment: prepared };
      stored = await intents.update(request.commandId, current =>
        current ? { op: 'noop', result: current } : { op: 'set', value: created, result: created },
      );
    }
    const payment = decodePreparedAgentPayment(stored.payment);
    if (
      stored.currency !== currencyTag ||
      payment.commandId !== request.commandId ||
      payment.entityId !== entityId.toLowerCase() ||
      payment.signerId !== signerId.toLowerCase() ||
      payment.targetEntityId !== request.targetEntityId.toLowerCase() ||
      payment.tokenId !== request.tokenId ||
      payment.amount !== request.amount ||
      BigInt(payment.maxDebit) > BigInt(validatedMaxDebit) ||
      BigInt(payment.senderAmount) > BigInt(validatedMaxDebit)
    ) {
      throw new Error('AGENT_PAYMENT_SAVED_INTENT_MISMATCH');
    }
    const attempt = await openAgentPaymentAttempt(adapter, intents, currencyTag, payment, validatedMaxDebit);
    return waitForAgentPaymentSettlement(adapter, attempt, {
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.pollIntervalMs !== undefined ? { pollIntervalMs: request.pollIntervalMs } : {}),
    });
  };

  const fetchPaid = async (url: string, paid: PaidFetchOptions): Promise<Response> => {
    const validatedMaxDebit = agentPaymentAmount(paid.maxDebit);
    const shared = {
      adapter,
      entityId,
      signerId,
      realm: paid.realm,
      recipient: paid.recipient,
      currency: paid.currency,
      maxDebit: validatedMaxDebit,
      intents,
    };
    const transportFetch = paid.fetchImpl ?? fetch;
    if (paid.protocol === 'x402') {
      const network = extractEip155Network(paid.currency);
      const headers = new Headers(paid.init?.headers);
      headers.set('X-XLN-Protocol', 'x402');
      const payFetch = wrapFetchWithPaymentFromConfig(transportFetch, {
        schemes: [{ network, client: xlnX402Client(shared) }],
        spendControls: {
          allowedAssets: [{ network, asset: paid.currency, maxAmountPerPayment: validatedMaxDebit }],
        },
      });
      return payFetch(url, { ...paid.init, headers });
    }
    const mppx = mppxClient.Mppx.create({
      methods: [xlnMppClient(shared)],
      polyfill: false,
      ...(paid.fetchImpl ? { fetch: paid.fetchImpl } : {}),
    });
    return mppx.fetch(url, paid.init);
  };

  const readPaymentStatus = (payment: PreparedAgentPayment): Promise<AgentPaymentStatus> =>
    readAgentPaymentStatus(adapter, payment);

  return { payAgent, fetchPaid, readPaymentStatus };
}

export type PaidServiceOptions = Readonly<{
  adapter: RuntimeAdapter;
  recipient: string;
  currency: string;
  realm: string;
  secretKey: string;
}>;

/** Merchant gateway serving HTTP endpoints behind verified bilateral XLN settlement (MPP + x402). */
export function createPaidService(options: PaidServiceOptions) {
  const mpp = mppxServer.Mppx.create({
    realm: options.realm,
    secretKey: options.secretKey,
    methods: [xlnMppServer({ adapter: options.adapter, recipient: options.recipient, currency: options.currency })],
  });
  const handleX402 = xlnX402Server(options);

  const issueOrder = (input: Readonly<{ orderId: string; amount: string; fromHeight?: number }>): XlnMppRequest =>
    xlnMppMethod.schema.request.parse({
      orderId: input.orderId,
      amount: input.amount,
      currency: options.currency,
      recipient: options.recipient,
      fromHeight: input.fromHeight ?? Math.max(1, options.adapter.currentHeight),
    });

  const serve = async (
    order: XlnMppRequest,
    request: Request,
    fulfill: () => Promise<Response> | Response,
    mode: Readonly<{ protocol?: 'auto' | 'mpp' | 'x402' }> = {},
  ): Promise<Response> => {
    const usesX402 =
      mode.protocol === 'x402' ||
      (mode.protocol !== 'mpp' &&
        (request.headers.has('PAYMENT-SIGNATURE') || request.headers.get('X-XLN-Protocol') === 'x402'));
    if (usesX402) return handleX402(order, request, fulfill);
    const result = await mpp.charge(order)(request);
    if (result.status === 402) return result.challenge;
    return result.withReceipt(await fulfill());
  };

  return { issueOrder, serve };
}
