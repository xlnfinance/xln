import { batchOpCount, isBatchEmpty, type JBatch } from '../../../core/jurisdiction/machine/batch';
import type { CliSession } from '../session';
import { submitAndWait } from '../session';
import { formatAmount } from '../presentation/tokens';

const BATCH_OPS = ['show', 'sign', 'clear'] as const;
export type BatchOp = (typeof BATCH_OPS)[number];

export const parseBatchOp = (value: string): BatchOp => {
  const op = BATCH_OPS.find(known => known === value);
  if (!op) throw new Error(`Unknown batch command: ${value}. Use ${BATCH_OPS.join('|')}`);
  return op;
};

const batchState = (session: CliSession) => {
  const replica = [...session.env.state.eReplicas.values()].find(entry => entry.state.entityId === session.entityId);
  if (!replica) throw new Error(`CLI_ENTITY_MISSING:${session.entityId}`);
  return replica.state.jBatchState;
};

export const draftBatch = (session: CliSession): JBatch | undefined => batchState(session)?.batch;

/** Every operation in one line, with whole ids: this is what the person signs. */
const describeBatch = (session: CliSession, batch: JBatch): string[] => {
  const lines = [
    ...batch.reserveToReserve.map(op => `Send ${formatAmount(session, op.amount, op.tokenId)} from your Reserve to the Reserve of ${op.receivingEntity}`),
    ...batch.reserveToCollateral.flatMap(op => op.pairs.map(pair =>
      `Move ${formatAmount(session, pair.amount, op.tokenId)} from your Reserve into the Account of ${op.receivingEntity} with ${pair.entity}`)),
    ...batch.reserveToExternalToken.map(op =>
      `Withdraw ${formatAmount(session, op.amount, op.tokenId)} from your Reserve to 0x${op.receivingEntity.slice(-40)}`),
    ...batch.disputeStarts.map(op => `Start a dispute with ${op.counterentity}`),
    ...batch.disputeFinalizations.map(op => `End the dispute with ${op.counterentity}`),
  ];
  const rest = batchOpCount(batch) - [batch.reserveToReserve, batch.reserveToCollateral, batch.reserveToExternalToken,
    batch.disputeStarts, batch.disputeFinalizations].reduce((sum, ops) => sum + ops.length, 0);
  if (rest > 0) lines.push(`${rest} other operations (settlements, deposits or proofs for a dispute)`);
  return lines.map(line => `  ${line}`);
};

export const formatBatch = (session: CliSession): string => {
  const state = batchState(session);
  const lines: string[] = [];
  if (state?.sentBatch) lines.push('Signed and sent, waiting for the network:', ...describeBatch(session, state.sentBatch.batch));
  for (const signed of state?.recoveryBatches ?? []) lines.push('Signed, goes out next:', ...describeBatch(session, signed));
  if (state && !isBatchEmpty(state.batch)) {
    lines.push('Waiting for your signature (`xln batch sign`, or `xln batch clear`):', ...describeBatch(session, state.batch));
  }
  return lines.length > 0 ? lines.join('\n') : 'The batch is empty.';
};

/** Signs the queued moves and sends them to the network, or drops the ones that nobody signed. */
export const executeBatch = async (session: CliSession, op: Exclude<BatchOp, 'show'>): Promise<string> => {
  const before = batchState(session);
  if (!before || isBatchEmpty(before.batch)) throw new Error('The batch is empty: nothing to sign or clear.');
  if (before.sentBatch) throw new Error('The network has not answered the last batch yet. Try again after it did.');
  const broadcasts = before.broadcastCount;
  const words = describeBatch(session, before.batch);
  await submitAndWait(session.env, {
    runtimeTxs: [],
    entityInputs: [{
      entityId: session.entityId,
      signerId: session.signerId,
      entityTxs: [op === 'sign' ? { type: 'j_broadcast', data: {} } : { type: 'j_clear_batch', data: { reason: 'console' } }],
    }],
  }, () => true, `batch:${op}`);
  const after = batchState(session);
  const done = op === 'sign' ? (after?.broadcastCount ?? 0) > broadcasts : !after || isBatchEmpty(after.batch);
  if (!done) throw new Error(`The batch was not ${op === 'sign' ? 'sent' : 'cleared'}. Look at \`xln history\`.`);
  return [op === 'sign' ? 'Signed and sent:' : 'Cleared, nothing was sent:', ...words].join('\n');
};
