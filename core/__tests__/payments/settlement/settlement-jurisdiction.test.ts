import assert from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { isProposedAccountFrame } from '../../../account/consensus/result';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { generateLazyEntityId } from '../../../entity/factory';
import { buildSettlementHankoDraft } from '../../../entity/tx/handlers/payments/settle';
import { attachAccountDraftHankosAsEntity } from '../../../qa/account/draft';
import { createEmptyEnv } from '../../../runtime';
import { attachSettlementHankoWitness, writableAccount } from '../../helpers/consensus/settlement-transition';
import { installJurisdictions, makeJurisdiction, makeState } from '../../helpers/cross-j';

const signedSettlement = async () => {
  const seed = 'settlement-local-record';
  const env = createEmptyEnv(seed);
  env.quietRuntimeLogs = true;
  env.state.timestamp = 10_000;
  const jurisdiction = makeJurisdiction('test', 31337, 'dd', 'ee');
  installJurisdictions(env, jurisdiction);
  const identity = (slot: string) => {
    const signer = deriveSignerAddressSync(seed, slot).toLowerCase();
    registerSignerKey(env, signer, deriveSignerKeySync(seed, slot));
    return { signer, id: generateLazyEntityId([signer], 1n).toLowerCase() };
  };
  const owner = identity('owner');
  const peer = identity('peer');
  const sender = makeState(owner.id, owner.signer, jurisdiction, peer.id);
  const receiver = makeState(peer.id, peer.signer, jurisdiction, owner.id);
  const account = writableAccount(sender, peer.id);
  const recipient = writableAccount(receiver, owner.id);
  const context = () => createAccountConsensusContext(env);
  const propose = async () => {
    const proposal = await proposeAccountFrame(context(), account, env.state.timestamp, 0);
    assert(isProposedAccountFrame(proposal));
    return attachAccountDraftHankosAsEntity(env, owner.id, owner.signer, proposal);
  };
  account.mempool.push({
    type: 'settle_transition',
    data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: owner.id < peer.id },
  });
  const opened = await applyAccountInput(context(), recipient, await propose());
  assert(opened.ok && opened.response?.kind === 'ack' && opened.hashesToSign);
  const signedAck = await attachAccountDraftHankosAsEntity(env, peer.id, peer.signer, {
    accountInput: opened.response,
    hashesToSign: opened.hashesToSign,
  });
  const ack = await applyAccountInput(context(), account, signedAck);
  assert(ack.ok);
  expect(recipient.currentHeight).toBe(1);
  env.state.timestamp += 1_000;
  const draft = buildSettlementHankoDraft(account, sender, peer.id, env);
  await attachSettlementHankoWitness(env, sender, peer.id, draft.tx, draft.hashesToSign, 2);
  const input = await propose();
  assert(input.kind === 'ack_frame');
  expect(input.proposal.frame.accountTxs).toMatchObject([{ type: 'settle_transition', data: { kind: 'hanko' } }]);
  return { context: context(), recipient, input };
};

test.each(['missing', 'ambiguous'])('local jurisdiction %s during a signed settlement halts without a dispute', async issue => {
  const { context, recipient, input } = await signedSettlement();
  const local = new Map(context.jReplicas);
  const [replica] = local.values();
  assert(replica);
  if (issue === 'missing') local.clear();
  else local.set('duplicate', { ...replica, name: 'duplicate' });
  const root = computeAccountStateRoot(recipient.state);
  await expect(applyAccountInput({ ...context, jReplicas: local }, recipient, input)).rejects.toMatchObject({
    disposition: 'halt_runtime',
    code: 'SETTLEMENT_LOCAL_JURISDICTION_INVALID',
  });
  expect(recipient.currentHeight).toBe(1);
  expect(computeAccountStateRoot(recipient.state)).toBe(root);
  expect(recipient.activeDispute).toBeUndefined();
  const accepted = await applyAccountInput(context, recipient, input);
  expect(accepted.ok).toBe(true);
  expect(recipient.currentHeight).toBe(2);
});
