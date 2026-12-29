import { foundationDraft, foundationQueue, readFoundationQuote, type FoundationPrice } from './foundation-fee';
import { ethers } from 'ethers';
import { JURISDICTION } from '../../../config/constants';
import { isEntityActiveLeader } from '../../../entity/consensus/leader';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import type { EntityReplica, EntityState } from '../../../entity/types';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { isBatchEmpty, type JBatch } from '../../../jurisdiction/machine/batch';
import type { UnixMs } from '../../../protocol/units';
import type { SignedTransaction } from '../../../protocol/wire/tron-transaction';
import { decodePreparedJWires, type PreparedJWires } from '../../decode/prepared-j-wire';
import { listAwaitedEnds, listFailedReveals, type AwaitedEnd, type FailedReveal } from '../../registration/reveal-carrier';
import type { RuntimeReplica } from '../../types';
import { evidenceDeadlines } from '../evm/evidence-deadline';
import { earliestResponseDeadline } from '../evm/evm-replacement';
import { getMatchingJSubmitState } from '../j-submit-state';
import { getLiveJAdapter } from '../live-jadapters';

/**
 * `units` is the gas of the next transaction, `later` that of each one which follows it from the same queue, at the price
 * of its own moment. `tip` is null where the network has one price for everybody. Nothing above `highest` is signed.
 */
type GasPrice = { units: bigint; later: bigint[]; perUnit: bigint; tip: bigint | null; highest: bigint | null };

type FoundationQuote = FoundationPrice & {
  entityId: string;
  height: number;
  /** A local failure is conclusive even when the network cannot quote its fee. */
  reserveIssue?: 'active-debt' | 'reserve';
};

/** What a person has to know before signing chain work, and why signed work does not arrive. Amounts are in wei, on TRON in sun. */
export type JGasCheck = {
  /** The draft fee, or the first signed call while neither a draft nor a sent batch exists. */
  foundationFee?: FoundationQuote;
  sentFoundationFee?: FoundationQuote;
  /** The coin that the signer of this Entity has. Null when the network did not answer; `chainError` says why. */
  native: bigint | null;
  /** The most that the next transaction can cost: exact once it is signed, before that a cautious estimate. */
  needed: bigint | null;
  /** What the next batch costs before it is signed. Null while one is signed or the network did not answer. */
  price: GasPrice | null;
  /**
   * Another key pays for the batches here: on a shared board its leader, on a local test network the test key.
   * A copied reveal and a direct transfer are always paid by the signer.
   */
  sponsored: boolean;
  chainError: string | null;
  /**
   * The last answer to the batch that is sent now, unless it only waits for the chain. After a final one nothing sends
   * the batch again. `refused` is a no of the contract that one node reports: it may lie, so the wallet goes on trying,
   * and it may last for ever, so the person can take the batch away. `signed` says that a transaction for it exists, so
   * that the network may already have it.
   */
  failure: { message: string; failedAt: number; final: boolean; refused: boolean; signed: boolean } | null;
  /** When the first answer, secret or reveal that waits in a batch stops counting. */
  deadline: UnixMs | null;
  failedReveals: FailedReveal[];
  /** The disputes whose end waits for the result of a swap, also while no batch holds it. */
  awaitedEnds: AwaitedEnd[];
};

type CommittedGasFacts = Pick<JGasCheck, 'failure' | 'deadline' | 'failedReveals' | 'awaitedEnds'> & {
  adapter: JAdapter | undefined;
  signerId: string;
  leads: boolean;
  wires: PreparedJWires | null;
  gasUnits: bigint[];
  draft: ReturnType<typeof foundationDraft>;
  sentDraft: ReturnType<typeof foundationDraft>;
  feeQueue?: ReturnType<typeof foundationQueue>;
  draftIdentity: { entityId: string; height: number } | null;
  sentIdentity: { entityId: string; height: number } | null;
  signerPays: boolean;
};

/** The gas that a transaction without a transformer stays below in ordinary use. The faucet budgets the same. */
const ORDINARY_GAS = 1_000_000n;
/** A network that is down must not hold back the reason it gave before. */
const RPC_ANSWER_MS = 5_000;
/** The chain only needs more time and nothing went wrong. The submission log does not call them errors either. */
const ORDINARY_WAITS = new Set([
  'J_SUBMIT_TRANSACTION_NOT_MINED',
  'DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME',
  'STALE_FINALIZATION_AWAITING_FINALITY',
]);

const gasUnitsOf = (batch: JBatch): bigint =>
  batch.disputeFinalizations.some(({ finalProofbody }) => finalProofbody.transformers.length > 0)
    ? BigInt(JURISDICTION.PROCESS_BATCH_GAS_LIMIT)
    : ORDINARY_GAS;

/** A later transaction may have a different payer. Keep the first call in the same order we use for gas. */
const gasPlan = ({ jBatchState, timestamp }: EntityState) => {
  let first = jBatchState?.sentBatch?.batch;
  const gasUnits = first ? [gasUnitsOf(first)] : [];
  if (!jBatchState) return { first, gasUnits };
  let queue: Parameters<typeof nextBroadcast>[0] = jBatchState;
  for (;;) {
    // An exit that is not due yet leaves too, only later.
    const next = nextBroadcast(queue, Math.floor(timestamp / 1000), false) ?? nextBroadcast(queue, Number.MAX_SAFE_INTEGER, false);
    if (!next) return { first, gasUnits };
    first ??= next.selected;
    gasUnits.push(gasUnitsOf(next.selected));
    const ordinaryNext = next.batchClass === 'dispute' || (next.batchClass === 'deadline' && queue.ordinaryNext);
    queue = { batch: next.draft, recoveryBatches: next.recoveryBatches, ...(ordinaryNext ? { ordinaryNext: true } : {}) };
  }
};

/** The attempt for the sent batch that holds a signed transaction. The outbox keeps it until the batch is over. */
const signedAttempt = (env: RuntimeReplica, { entityId, state }: EntityReplica) => {
  const hash = state.jBatchState?.sentBatch?.batchHash;
  if (!hash) return undefined;
  return (env.infrastructure?.pendingCommittedJOutbox ?? []).flatMap(({ jTxs }) => jTxs)
    .flatMap(tx => tx.type === 'batch' && tx.data.batchHash === hash && tx.entityId.toLowerCase() === entityId.toLowerCase()
      ? [tx.data.runtimeSubmitAttempt] : [])
    .find(attempt => attempt?.rawTransaction !== undefined);
};

const firstDeadline = (state: EntityState, batches: readonly JBatch[]): UnixMs | null => {
  const answer = earliestResponseDeadline(state, batches.flatMap(batch => batch.counterDisputes));
  return batches.flatMap(batch => evidenceDeadlines(state, batch))
    .reduce<UnixMs | null>((first, deadline) => first === null || deadline < first ? deadline : first, answer);
};

/** Copies what is committed. The caller holds the read lease, so nothing here waits for a network. */
export const collectGasFacts = (env: RuntimeReplica, replica: EntityReplica): CommittedGasFacts => {
  const { state, signerId } = replica;
  const adapter = getLiveJAdapter(env, state.config.jurisdiction?.name ?? '');
  const sent = state.jBatchState?.sentBatch?.batch;
  const draft = state.jBatchState?.batch;
  const { first, gasUnits } = gasPlan(state);
  // Between a confirmation and the next automatic send, only the signed queue may remain.
  const preview = draft && !isBatchEmpty(draft) ? draft : sent ? undefined : first;
  const batches = [sent, draft].flatMap(batch => batch ? [batch] : []);
  const local = getMatchingJSubmitState(replica);
  const failure = local?.terminalFailure ?? local?.lastFailure;
  const signed = signedAttempt(env, replica);
  const onlyWaits = ORDINARY_WAITS.has(failure?.adapterFailure?.code ?? '');
  return {
    adapter,
    signerId,
    leads: isEntityActiveLeader(replica),
    // Without its network a signed transaction cannot be read, and the reason and the deadline are needed most then.
    wires: adapter ? decodePreparedJWires(signed?.rawTransaction, signed?.competingTransactions, adapter.mode === 'tron') : null,
    gasUnits,
    draft: preview ? foundationDraft(state, preview) : null,
    feeQueue: foundationQueue(state),
    sentDraft: sent ? foundationDraft(state, sent) : null,
    sentIdentity: sent ? { entityId: state.entityId, height: state.height } : null,
    draftIdentity: preview ? { entityId: state.entityId, height: state.height } : null,
    signerPays: (first?.externalTokenToReserve.length ?? 0) > 0,
    failure: failure && !onlyWaits ? {
      message: failure.message,
      failedAt: failure.failedAt,
      final: failure === local?.terminalFailure,
      refused: failure.adapterFailure?.code === 'CALL_EXCEPTION' && !/missing revert data/i.test(failure.message),
      signed: signed !== undefined,
    } : null,
    deadline: firstDeadline(state, batches),
    failedReveals: listFailedReveals(env, state),
    awaitedEnds: listAwaitedEnds(env, replica),
  };
};

const signedCost = (tx: SignedTransaction): bigint =>
  tx instanceof ethers.Transaction ? tx.gasLimit * (tx.maxFeePerGas ?? tx.gasPrice ?? 0n) + tx.value : tx.feeLimit + tx.value;

const costFor = async (
  { provider, maxFeePerGasWei }: JAdapter,
  wires: PreparedJWires | null,
  [units = ORDINARY_GAS, ...later]: readonly bigint[],
): Promise<Pick<JGasCheck, 'needed' | 'price'>> => {
  if (wires) {
    const receipts = await Promise.all([wires.active, ...wires.siblings].map(({ hash }) => provider.getTransactionReceipt(hash)));
    // Its cost has left the balance already, so nothing more is needed.
    return { needed: receipts.some(receipt => receipt !== null) ? 0n : signedCost(wires.active), price: null };
  }
  const fees = await provider.getFeeData();
  const highest = maxFeePerGasWei ?? null;
  const market = fees.maxFeePerGas ?? fees.gasPrice;
  if (market === null) return { needed: null, price: null };
  const perUnit = highest !== null && market > highest ? highest : market;
  const tip = fees.maxPriorityFeePerGas;
  return { needed: units * perUnit, price: { units, later, perUnit, tip: tip !== null && tip > perUnit ? perUnit : tip, highest } };
};

const withinAnswerTime = async <T>(read: Promise<T>): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), RPC_ANSWER_MS);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
};

export const readGasCheck = async (
  { adapter, signerId, leads, wires, gasUnits, signerPays, draft, sentDraft, feeQueue, draftIdentity, sentIdentity, ...known }: CommittedGasFacts,
): Promise<JGasCheck> => {
  const unknown = { ...known, native: null, needed: null, price: null, sponsored: false };
  const readFee = async (
    projection: CommittedGasFacts['draft'], identity: CommittedGasFacts['draftIdentity'], queue?: CommittedGasFacts['feeQueue'],
  ): Promise<FoundationQuote | undefined> => {
    const source = projection ?? identity;
    if (!source) return undefined;
    const { entityId, height } = source;
    const local = { entityId, height, ...(projection?.blocked ? { reserveIssue: projection.blocked } : {}) };
    const exempt = !projection || projection.exempt;
    if (exempt && !queue) return { ...local, estimate: null };
    if (adapter) {
      // A zero charge is a valid answer. A late or failed RPC leaves the charge unknown.
      const answer = await withinAnswerTime(readFoundationQuote(adapter, projection, queue))
        .catch(() => null);
      if (answer) return { ...local, ...answer, ...(exempt ? { estimate: null } : {}) };
    }
    return { ...local, estimate: exempt ? null : 'unavailable' };
  };
  const gas = async (): Promise<JGasCheck> => {
    if (!adapter) return { ...unknown, chainError: 'J_GAS_NETWORK_NOT_CONNECTED' };
    const answer = await withinAnswerTime(Promise.all([
      adapter.provider.getBalance(signerId),
      costFor(adapter, wires, gasUnits),
      adapter.signer.getAddress(),
    ]));
    if (!answer) return { ...unknown, chainError: 'J_GAS_NETWORK_SILENT' };
    const [native, { needed, price }, adapterPayer] = answer;
    // An adapter that holds no key of its own answers with the zero address.
    const payer = wires?.active.from ?? (signerPays || adapterPayer === ethers.ZeroAddress ? signerId : adapterPayer);
    return {
      ...known,
      native,
      needed,
      price,
      sponsored: !leads || payer.toLowerCase() !== signerId.toLowerCase(),
      chainError: needed === null ? 'J_GAS_NETWORK_PRICE_MISSING' : null,
    };
  };
  const [result, foundationFee, sentFoundationFee] = await Promise.all([
    gas().catch((error: unknown) => ({ ...unknown, chainError: error instanceof Error ? error.message : String(error) })),
    readFee(draft, draftIdentity, feeQueue),
    readFee(sentDraft, sentIdentity),
  ]);
  return {
    ...result,
    ...(foundationFee ? { foundationFee } : {}),
    ...(sentFoundationFee ? { sentFoundationFee } : {}),
  };
};
