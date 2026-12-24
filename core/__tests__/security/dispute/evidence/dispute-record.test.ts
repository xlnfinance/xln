import { expect, test } from 'bun:test';
import { createEmptyEnv } from '../../../../runtime';
import { createDisputeRecorder } from '../../../../entity/tx/j-events-observations/dispute-record';
import { getJEventJurisdictionRef } from '../../../../jurisdiction/machine/event-observation';
import { createEmptyBatch } from '../../../../jurisdiction/machine/batch';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import type { EntityCandidateEffect } from '../../../../entity/types';
import type { JurisdictionEvent } from '../../../../types/jurisdiction-events';
import { addReplica, addr, entity, getTestAccountForWrite, installJurisdictions, makeJurisdiction, makeState, putTestAccountDelta, registerTestSigner } from '../../../helpers/cross-j';
import { applyJEventRange } from '../../../helpers/j-history';

const records = (effects: readonly EntityCandidateEffect[]) =>
  effects.flatMap(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'DisputeRecord' ? [effect.data] : []);

const setup = (left: boolean) => {
  const seed = `dispute-record-${left}`;
  const env = createEmptyEnv(seed);
  const signer = registerTestSigner(env, seed);
  const [me, peer] = left ? [entity('11'), entity('22')] : [entity('22'), entity('11')];
  const jurisdiction = makeJurisdiction('dispute-record', 31_337, 'dd', 'ee');
  installJurisdictions(env, jurisdiction);
  const state = makeState(me, signer, jurisdiction, peer);
  addReplica(env, state, signer);
  const account = getTestAccountForWrite(state, peer);
  // The left side owns 700 of the 1000 that are locked, by chain and by signature together.
  putTestAccountDelta(account, { ...account.state.deltas.get(1)!, collateral: 1_000n, ondelta: 900n, offdelta: -200n });
  state.reserves.set(1, 50n);
  const proof = buildAccountProofBody(account, addr('99'));
  const txHash = entity('bb');
  const balance = (newBalance: string): JurisdictionEvent => ({ type: 'ReserveUpdated', transactionHash: txHash, data: { entity: me, tokenId: 1, newBalance } });
  const finalized: JurisdictionEvent = { type: 'DisputeFinalized', transactionHash: txHash, data: {
    sender: me, counterentity: peer, initialNonce: '7', initialProofbodyHash: proof.proofBodyHash, finalProofbodyHash: proof.proofBodyHash,
    finalizationEvidenceHash: entity('00'), finalProofbody: proof.proofBodyStruct,
  } };
  return { env, signer, jurisdiction, state, me, peer, proof, txHash, balance, finalized };
};

test.each([[true, 700n], [false, 300n]])('a dispute records its claim at the start and at a newer proof, left=%s', (left, amount) => {
  const { state, me, peer, proof, txHash } = setup(left);
  const read = createDisputeRecorder();
  const seen = (event: JurisdictionEvent) => records(read(state, event, [event]));
  const body = { nonce: 7, proposerIsLeft: left, proofbodyHash: proof.proofBodyHash };
  const row = { entityId: me, counterpartyId: peer, tokenId: 1, amount, txHash };
  expect(seen({ type: 'DisputeStarted', transactionHash: txHash, data: {
    ...body, nonce: '7', sender: me, counterentity: peer, watchSeed: entity('01'), starterInitialArguments: '0x', starterCounterArguments: '0x',
    starterCounterProofbodyHash: entity('00'), initialProofbody: proof.proofBodyStruct, disputeTimeout: 9, disputeStartTimestamp: 1, leftResponseSeconds: 1, rightResponseSeconds: 1,
  } })).toEqual([{ ...row, stage: 'started', byUs: true }]);
  expect(seen({ type: 'CounterDisputeRegistered', transactionHash: txHash, data: { ...body, sender: peer, counterentity: me, counterProofbody: proof.proofBodyStruct } }))
    .toEqual([{ ...row, stage: 'answered', byUs: false }]);
});

test('the payout is what the reserve gained, and it is left out when the own batch also moved the reserve', async () => {
  const { env, signer, jurisdiction, state, me, peer, txHash, balance, finalized } = setup(true);
  const effects: EntityCandidateEffect[] = [];
  const blockNumber = 22;
  // Collateral first, then the reserve of the debtor: two balances and one payout.
  const events = [balance('750'), balance('800'), finalized];
  await applyJEventRange(state, {
    from: signer, jurisdictionRef: getJEventJurisdictionRef(jurisdiction), blockNumber, blockHash: entity('aa'), observedAt: blockNumber,
    transactionHash: txHash, event: finalized, events,
  }, env, effects);
  const row = { entityId: me, counterpartyId: peer, stage: 'finished', byUs: true, txHash };
  expect(records(effects)).toEqual([{ ...row, tokenId: 1, amount: 750n }]);
  expect(effects.some(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'ReserveReceived')).toBe(false);

  const own: JurisdictionEvent = { type: 'HankoBatchProcessed', transactionHash: txHash, data: { entityId: me, batchHash: entity('b1'), nonce: 1 } };
  const paid = (deposits: number) => {
    const batch = createEmptyBatch();
    batch.externalTokenToReserve.length = deposits;
    const now = { ...state, jBatchState: { sentBatch: { batch } } } as unknown as typeof state;
    const read = createDisputeRecorder();
    const block = [balance('40'), finalized, own];
    return records(block.flatMap(event => read(now, event, block)));
  };
  expect(paid(0)).toEqual([{ ...row, tokenId: 1, amount: -10n }]);
  expect(paid(1)).toEqual([row]);
});
