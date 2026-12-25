import { PAYOUT_RULE, buildDisputeFinalizeTx, buildPrepareDisputeTx, disputeView, finalizeWaitsUntil } from '../../../core/node/api/disputes/wallet';
import { laneOf, readAccountDispute } from '../../../core/node/api/disputes/reading';
import { getEntityJAdapter, isLeftEntity } from '../../../core/runtime.ts';
import type { EntityTx } from '../../../core/types/entity-tx';
import { findAccount } from '../accounts';
import type { AccountReplica } from '../runtime-types';
import type { CliSession } from '../session';
import { submitAndWait } from '../session';
import { formatAmount, tokenSymbol } from '../presentation/tokens';

const DISPUTE_OPS = ['show', 'start', 'finish'] as const;
export type DisputeOp = (typeof DISPUTE_OPS)[number];

export const parseDisputeOp = (value: string): DisputeOp => {
  const op = DISPUTE_OPS.find(known => known === value);
  if (!op) throw new Error(`Unknown dispute command: ${value || 'none'}. Use ${DISPUTE_OPS.join('|')}`);
  return op;
};

const when = (ms: number): string => new Date(ms).toISOString();

const entityState = (session: CliSession) => {
  const replica = [...session.env.state.eReplicas.values()].find(entry => entry.state.entityId === session.entityId);
  if (!replica) throw new Error(`CLI_ENTITY_MISSING:${session.entityId}`);
  return replica.state;
};

const requireAccount = (session: CliSession, counterpartyId: string): AccountReplica => {
  const account = findAccount(session.env, session.entityId, counterpartyId);
  if (!account) throw new Error(`No account with ${counterpartyId}.`);
  return account;
};

const progress = (session: CliSession, counterpartyId: string) => {
  const state = entityState(session);
  const view = disputeView(requireAccount(session, counterpartyId), isLeftEntity(session.entityId, counterpartyId), state.jBatchState?.batch ?? null);
  const waitsUntil = finalizeWaitsUntil(state, counterpartyId, view.timeout);
  const endInDraft = state.jBatchState?.batch.disputeFinalizations.some(op => op.counterentity.toLowerCase() === counterpartyId) ?? false;
  return { view, waitsUntil, endInDraft, answerable: state.timestamp < view.timeout * 1000 };
};

const progressWords = (session: CliSession, counterpartyId: string): string => {
  const { view, waitsUntil, endInDraft, answerable } = progress(session, counterpartyId);
  switch (view.phase) {
    case 'none': return 'There is no dispute.';
    case 'preparing': return 'The Account is frozen and your open orders are being withdrawn. The dispute joins the batch right after that.';
    case 'queued': return 'The Account is frozen. The dispute waits in the batch: `xln batch sign` sends it.';
    case 'sent': return 'The dispute is sent. The network has not confirmed it yet.';
    case 'closed': return 'The dispute is over and this Account is closed for good.';
    case 'active':
      if (view.finalizeQueued) {
        return endInDraft ? 'The end of the dispute is in the batch. This wallet sends it by itself while it is open, or `xln batch sign` does.'
          : 'The end of the dispute is sent. The network has not confirmed it yet.';
      }
      if (answerable) {
        return `The dispute is open, started by ${view.startedByUs ? 'you' : 'the other side'}. It can be answered until ${when(view.timeout * 1000)}. ` +
          'Open this wallet after that, or keep `xln daemon` running, with money for the network fee: it then ends the dispute by itself.';
      }
      return waitsUntil === null ? `The time to answer is over: \`xln dispute finish ${counterpartyId}\`.`
        : `The time to answer is over. The contract waits until ${when(waitsUntil)}.`;
  }
};

/** What comes back from where, before the person freezes anything. */
const payoutWords = async (session: CliSession, account: AccountReplica, counterpartyId: string): Promise<string[]> => {
  const adapter = getEntityJAdapter(session.env, session.entityId, session.signerId);
  if (!adapter) throw new Error(`No connection to ${session.jurisdictionName}.`);
  const { preview, lockable, block } = await readAccountDispute(adapter, account);
  const isLeft = isLeftEntity(session.entityId, counterpartyId);
  const money = (tokenId: number, amount: bigint) => formatAmount(session, amount, tokenId);
  const rows = [...preview.tokens].flatMap(([tokenId, result]) => {
    const { mine, theirs, weOwe, short, paid, debt } = laneOf(result, isLeft);
    if (mine + theirs + short === 0n) return [];
    const lines = [`  From collateral to your Reserve: ${money(tokenId, mine)}`];
    if (theirs > 0n) lines.push(`  From collateral to the other side: ${money(tokenId, theirs)}`);
    if (short > 0n && lockable.has(tokenId)) lines.push(`  Owed beyond collateral: ${money(tokenId, short)}. This Reserve can be locked, so what it would pay is not known.`);
    else if (short > 0n) {
      lines.push(`  From ${weOwe ? 'your Reserve to the other side' : 'the Reserve of the other side to yours'}: ${money(tokenId, paid)}`);
      lines.push(`  ${weOwe ? 'You would still owe as a debt' : 'May stay a debt to you'}: ${money(tokenId, debt)}`);
    }
    return [tokenSymbol(session, tokenId), ...lines];
  });
  const { payments, orders, pulls } = preview.open;
  const { leftResponseSeconds: left, rightResponseSeconds: right } = account.state.disputeConfig;
  const hours = (seconds: number): string => `${seconds / 3_600} h`;
  return [
    `If a dispute started now, by the last balance that both sides signed (${when(account.currentFrame.timestamp)}):`,
    ...(rows.length > 0 ? rows : ['  Nothing is locked or owed here, so it would move nothing.']),
    PAYOUT_RULE,
    `Reserves as of block ${block}. They can change before a dispute ends.`,
    ...(payments + pulls > 0 ? [`Not counted: ${payments} open payments and ${pulls} cross-network swaps, because nothing is published for them.`] : []),
    ...(orders > 0 ? [`Not counted: ${orders} open orders. They would be withdrawn.`] : []),
    ...(preview.custom > 0 ? [`Not counted: ${preview.custom} other contracts, which only the chain can compute.`] : []),
    `The other side has ${hours(left + right)} to answer. Agreed in this Account: ${hours(isLeft ? right : left)} theirs, ${hours(isLeft ? left : right)} yours.`,
  ];
};

const send = (session: CliSession, tx: EntityTx): Promise<number> => submitAndWait(session.env, {
  runtimeTxs: [], entityInputs: [{ entityId: session.entityId, signerId: session.signerId, entityTxs: [tx] }],
}, () => true, tx.type);

const start = async (session: CliSession, counterpartyId: string, confirmed: boolean): Promise<string> => {
  const account = requireAccount(session, counterpartyId);
  if (progress(session, counterpartyId).view.phase !== 'none') throw new Error(progressWords(session, counterpartyId));
  if (!account.counterpartyDisputeProofHanko) throw new Error('The other side has not signed this Account yet, so there is no balance to dispute with.');
  const figures = await payoutWords(session, account, counterpartyId);
  if (!confirmed) {
    return [...figures, '', 'Nothing is frozen yet. A dispute closes this Account for good. To start it:',
      `  xln dispute start ${counterpartyId} --yes`].join('\n');
  }
  await send(session, buildPrepareDisputeTx(counterpartyId));
  if (progress(session, counterpartyId).view.phase === 'none') throw new Error('The dispute was refused. Look at `xln history`.');
  const deadline = (account.state.locks?.size ?? 0) + (account.state.pulls?.size ?? 0) > 0
    ? ['A payment or a swap here has a deadline. If this wallet holds its proof, the dispute is sent at once, without `batch sign`.'] : [];
  return [...figures, '', ...deadline, progressWords(session, counterpartyId)].join('\n');
};

const finish = async (session: CliSession, counterpartyId: string): Promise<string> => {
  const { view, waitsUntil, answerable } = progress(session, counterpartyId);
  if (view.phase === 'closed' || view.finalizeQueued) return progressWords(session, counterpartyId);
  if (view.phase !== 'active' || answerable || waitsUntil !== null) throw new Error(progressWords(session, counterpartyId));
  await send(session, buildDisputeFinalizeTx(counterpartyId));
  if (!progress(session, counterpartyId).view.finalizeQueued) throw new Error('The end of the dispute was refused. Look at `xln history`.');
  return progressWords(session, counterpartyId);
};

/** Starting only fills the batch: `xln batch sign` sends it. An open wallet ends a dispute by itself once the contract allows it. */
export const executeDispute = async (session: CliSession, op: DisputeOp, counterparty: string, confirmed: boolean): Promise<string> => {
  const counterpartyId = counterparty.toLowerCase();
  if (op === 'start') return start(session, counterpartyId, confirmed);
  if (op === 'finish') return finish(session, counterpartyId);
  const account = requireAccount(session, counterpartyId);
  const words = progressWords(session, counterpartyId);
  return progress(session, counterpartyId).view.phase === 'none'
    ? [words, ...await payoutWords(session, account, counterpartyId)].join('\n') : words;
};
