import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { expect, test } from 'bun:test';
import type { EntityInput, EntityState } from '../../../entity/types';
import { adoptMinedBatch, applyHankoBatchProcessedEvent, queueLocalJBatchBroadcast } from '../../../entity/tx/j-events-batch';
import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { handleJBroadcast, nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { handleR2R } from '../../../entity/tx/handlers/j-batch/moves/r2r';
import { validateEntityTx } from '../../../entity/tx-validation';
import { batchAddReserveToReserve, batchAddRevealSecret, createEmptyBatch, initJBatch, type JBatch } from '../../../jurisdiction/machine/batch';
import { safeStringify } from '../../../protocol/serialization';
import { createEmptyEnv } from '../../../runtime';
import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { addr, entity, installJurisdictions, makeAccount, makeJurisdiction, makeState } from '../../helpers/cross-j';

// Only the person sends a move. What protects money in a dispute leaves by itself and takes no unsigned move along.
const OWNER = entity('11');
const PAYEE = entity('22');
type Broadcast = Extract<EntityTx, { type: 'j_broadcast' }>;
const SIGNED: Broadcast = { type: 'j_broadcast', data: {} };

const setup = () => {
  const env = createEmptyEnv('unsigned-draft-waits');
  const jurisdiction = makeJurisdiction('unsigned-draft-waits', 31337, 'a1', 'b2');
  installJurisdictions(env, jurisdiction);
  const state = makeState(OWNER, addr('35'), jurisdiction, PAYEE);
  state.timestamp = 1_000;
  state.reserves.set(1, 1_000n);
  state.jBatchState = initJBatch();
  const batch = () => state.jBatchState!;
  const requested = (outputs: EntityInput[]): Broadcast | undefined =>
    outputs.flatMap(output => output.entityTxs ?? []).find((tx): tx is Broadcast => tx.type === 'j_broadcast');
  const send = async (tx: Broadcast): Promise<void> => void await handleJBroadcast(state, tx, env);
  return {
    state, env, send, requested,
    move: (amount: bigint) => batchAddReserveToReserve(batch(), PAYEE, 1, amount),
    reveal: (byte: string) => batchAddRevealSecret(batch(), addr('44'), entity(byte)),
    /** What a deadline does: it asks for a send of its own. */
    sendByItself: async () => {
      const outputs: EntityInput[] = [];
      queueLocalJBatchBroadcast(state, outputs);
      const tx = requested(outputs);
      if (tx) await send(tx);
    },
    /** The chain confirms the batch in flight, and whatever follows by itself is sent. */
    confirm: async () => {
      const sent = batch().sentBatch!;
      const outputs: EntityInput[] = [];
      await applyHankoBatchProcessedEvent({
        newState: state, blockNumber: 1, outputs,
        event: { type: 'HankoBatchProcessed', data: { entityId: OWNER, batchHash: sent.batchHash, nonce: sent.entityNonce } } as unknown as JurisdictionEvent,
      });
      const tx = requested(outputs);
      if (tx) await send(tx);
    },
  };
};

const CLOSED = entity('44');
const answer = (counterentity: string): JBatch['counterDisputes'][number] => ({
  counterentity, initialNonce: 1, initialProofbodyHash: entity('55'), counterNonce: 2, proposerIsLeft: true, sig: '0x66',
  counterProofbody: { watchSeed: entity('66'), leftResponseSeconds: 1, rightResponseSeconds: 1, offdeltas: [], tokenIds: [], transformers: [] },
});
/** An Account without an open dispute: the chain refuses an answer for it. */
const installClosedDispute = (state: EntityState): void => {
  const { chainId, depositoryAddress } = state.config.jurisdiction!;
  state.accounts.set(CLOSED, makeAccount(OWNER, CLOSED, { chainId: chainId!, depositoryAddress: depositoryAddress! }));
};

const inFlight = (state: EntityState) => {
  const batch = state.jBatchState?.sentBatch?.batch;
  return batch ? { moves: batch.reserveToReserve.map(op => op.amount), reveals: batch.revealSecrets.length } : null;
};
const unsigned = (state: EntityState) => state.jBatchState!.batch.reserveToReserve.map(op => op.amount);

test('a send that nobody signed takes the dispute step and leaves the move, also after its receipt', async () => {
  const { state, move, reveal, sendByItself, confirm } = setup();
  move(10n);
  reveal('61');
  await sendByItself();
  expect(inFlight(state)).toEqual({ moves: [], reveals: 1 });
  await confirm();
  expect(inFlight(state)).toBeNull();
  await sendByItself();
  expect(inFlight(state)).toBeNull();
  expect(unsigned(state)).toEqual([10n]);
});

test('a dispute step that comes while a batch is in flight follows it without the unsigned move', async () => {
  const { state, move, reveal, send, sendByItself, confirm } = setup();
  move(10n);
  await send(SIGNED);
  move(20n);
  reveal('61');
  state.jBatchState!.autoBroadcastDraft = true;
  await confirm();
  expect(inFlight(state)).toEqual({ moves: [], reveals: 1 });
  await confirm();
  await sendByItself();
  expect(inFlight(state)).toBeNull();
  expect(unsigned(state)).toEqual([20n]);
});

test('one signature sends the dispute step and then the moves of that moment, not one added later', async () => {
  const { state, move, reveal, send, confirm } = setup();
  move(10n);
  reveal('61');
  await send(SIGNED);
  expect(inFlight(state)).toEqual({ moves: [], reveals: 1 });
  move(20n);
  await confirm();
  expect(inFlight(state)).toEqual({ moves: [10n], reveals: 0 });
  await confirm();
  expect(inFlight(state)).toBeNull();
  expect(unsigned(state)).toEqual([20n]);
  await send(SIGNED);
  expect(inFlight(state)).toEqual({ moves: [20n], reveals: 0 });
});

test('a signed batch that is withdrawn and sent again takes no unsigned move along', async () => {
  const { state, env, move, send, requested, confirm } = setup();
  move(10n);
  await send(SIGNED);
  move(20n);
  const { outputs } = await handleJAbortSentBatch(state, { type: 'j_abort_sent_batch', data: {} } as Extract<EntityTx, { type: 'j_abort_sent_batch' }>, env);
  await send(requested(outputs)!);
  expect(inFlight(state)).toEqual({ moves: [10n], reveals: 0 });
  await confirm();
  expect(inFlight(state)).toBeNull();
  expect(unsigned(state)).toEqual([20n]);
});

const withdraw = async ({ state, env }: ReturnType<typeof setup>): Promise<EntityInput[]> => {
  const tx = { type: 'j_abort_sent_batch', data: { reason: 'no chain event', requeueToCurrent: true } } as const;
  return (await handleJAbortSentBatch(state, tx, env)).outputs;
};
const PRICED: Broadcast = { type: 'j_broadcast', data: { feeOverrides: { maxFeePerGasWei: '30' } } };

test('a move that the network did not take at the approved price waits for a new signature', async () => {
  const lane = setup();
  const { state, move, reveal, send, sendByItself, requested } = lane;
  move(10n);
  await send(PRICED);
  const copy = state.jBatchState!.sentBatch!;
  move(20n);
  expect(requested(await withdraw(lane))).toBeUndefined();
  await sendByItself();
  expect(inFlight(state)).toBeNull();
  expect(unsigned(state)).toEqual([10n, 20n]);
  expect(state.jBatchState!.recoveryBatches).toBeUndefined();
  // A step with a deadline still leaves by itself, without the move.
  reveal('61');
  await sendByItself();
  expect(inFlight(state)).toEqual({ moves: [], reveals: 1 });
  await withdraw(lane);
  await send({ type: 'j_broadcast', data: { feeOverrides: { maxFeePerGasWei: '90' } } });
  expect(inFlight(state)).toEqual({ moves: [], reveals: 1 });
  // The cheap copy arrives after all: its move is done and leaves the queue.
  const event = { type: 'HankoBatchProcessed', data: { entityId: OWNER, batchHash: copy.batchHash, nonce: copy.entityNonce } } as unknown as JurisdictionEvent;
  adoptMinedBatch(state, event as Parameters<typeof adoptMinedBatch>[1]);
  await applyHankoBatchProcessedEvent({ newState: state, blockNumber: 1, outputs: [], event });
  expect(state.jBatchState!.recoveryBatches?.flatMap(batch => batch.reserveToReserve.map(op => op.amount))).toEqual([20n]);
});

test('a dispute step that was sent at an approved price goes on by itself', async () => {
  const lane = setup();
  lane.reveal('61');
  await lane.send(PRICED);
  await lane.send(lane.requested(await withdraw(lane))!);
  expect(inFlight(lane.state)).toEqual({ moves: [], reveals: 1 });
});

test('moves that come back to a full draft can still be signed', async () => {
  const lane = setup();
  const { state, move, send, confirm } = lane;
  const add = (from: number, count: number): void => {
    for (let at = 0; at < count; at += 1) move(BigInt(from + at));
  };
  add(1, 50);
  await send(PRICED);
  add(51, 50);
  await withdraw(lane);
  expect(unsigned(state)).toHaveLength(100);
  await send(PRICED);
  expect(inFlight(state)!.moves.at(-1)).toBe(50n);
  await confirm();
  expect(inFlight(state)!.moves).toHaveLength(50);
  expect(inFlight(state)!.moves[0]).toBe(51n);
  await confirm();
  expect(inFlight(state)).toBeNull();
  expect(unsigned(state)).toEqual([]);
});

test('money that a signed move still waits to spend cannot be promised again', async () => {
  const { state, move, reveal, send } = setup();
  move(900n);
  reveal('61');
  await send(SIGNED);
  const next = async (amount: bigint) => handleR2R(createEntityFrameCandidateState(state), { type: 'r2r', data: { toEntityId: PAYEE, tokenId: 1, amount } });
  await expect(next(101n)).rejects.toThrow('Insufficient');
  expect(unsigned((await next(100n)).newState)).toEqual([100n]);
});

test('a refused step in a signed batch makes no unsigned move leave', async () => {
  const { state, env, move, send, sendByItself } = setup();
  installClosedDispute(state);
  move(10n);
  state.jBatchState!.batch.counterDisputes.push(answer(CLOSED));
  await send(SIGNED);
  // The answer is dropped before it is sent, so the signed move leaves at once.
  expect(inFlight(state)).toEqual({ moves: [10n], reveals: 0 });
  move(20n);
  const sent = state.jBatchState!.sentBatch!;
  sent.batch.counterDisputes.push(answer(CLOSED));
  await sendByItself();
  await handleJBroadcast(state, { type: 'j_broadcast', data: { automatic: true } }, env);
  expect(unsigned(state)).toEqual([20n]);
  expect(inFlight(state)).toEqual({ moves: [10n], reveals: 0 });
});

test('the mark of an automatic send only takes work away from it', () => {
  const lane = () => {
    const { state, move, reveal } = setup();
    const { batch } = state.jBatchState!;
    move(10n);
    reveal('61');
    batch.counterDisputes.push(answer(PAYEE));
    return { batch, recoveryBatches: [{ ...createEmptyBatch(), reserveToReserve: [{ receivingEntity: PAYEE, tokenId: 1, amount: 5n }] }] };
  };
  const drain = (automatic: boolean, ordinaryNext: boolean): string[] => {
    const sent: string[] = [];
    let next = nextBroadcast({ ...lane(), ...(ordinaryNext ? { ordinaryNext } : {}) }, 1, automatic);
    while (next) {
      for (const [family, ops] of Object.entries(next.selected)) for (const op of ops) sent.push(`${family}:${safeStringify(op)}`);
      next = nextBroadcast({ batch: next.draft, recoveryBatches: next.recoveryBatches }, 1, automatic);
    }
    return sent;
  };
  for (const ordinaryNext of [false, true]) {
    const signed = drain(false, ordinaryNext);
    const unmarked = signed.filter(op => !drain(true, ordinaryNext).includes(op));
    expect(signed).toHaveLength(4);
    expect(drain(true, ordinaryNext).every(op => signed.includes(op))).toBe(true);
    expect(unmarked).toEqual([expect.stringContaining('reserveToReserve')]);
  }
});

test('the mark is true or absent', () => {
  const check = (data: Record<string, unknown>) => () => validateEntityTx({ type: 'j_broadcast', data }, 'TEST');
  expect(check({})).not.toThrow();
  expect(check({ automatic: true })).not.toThrow();
  for (const data of [{ automatic: false }, { automatic: 1 }, { automatic: 'true' }, { automatic: null }, { automated: true }]) {
    expect(check(data)).toThrow();
  }
});
