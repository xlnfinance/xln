import { expect, test } from 'bun:test';
import { verifiedGossipAccountRoleEvidence } from '../../../account/config/role-evidence';
import { buildEntityProfileDescriptor, computeEntityProfileHash } from '../../../entity/profile/profile-descriptor';
import { handleProfileUpdateEntityTx } from '../../../entity/tx/handlers/system/basic';
import { getJurisdictionIdentityRef } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { buildPairHealth, planMeshBootstrapInputs } from '../../../node/orchestrator/hub/node/hub-mesh-plan';
import { accountOf, local, openNet, restart, settle, START } from '../../helpers/consensus/entity-net';
import { catalogTokenRegistry } from '../../helpers/j-replica';

test('mesh consent is signed independently after ACK, survives restore and leaves other inbound accounts private', async () => {
  const net = await openNet(true);
  const { hub, user: peer, payer, env } = net;
  const stack = env.state.jReplicas.get('LateFrame')!;
  stack.tokenRegistry = [{ ...catalogTokenRegistry[0]!, tokenType: 1, decimals: 8 }];
  const consent = (entityId: string, pinPublicAccount: string) => ({
    type: 'profile-update' as const, data: { profile: { entityId }, pinPublicAccount },
  });
  expect(() => handleProfileUpdateEntityTx(env, peer.replica.state, consent(peer.id, hub.id)))
    .toThrow('PROFILE_PUBLIC_ACCOUNT_INVALID');
  await settle(net, await local(env, peer, [{ type: 'setHubConfig', data: {} }], START + 1), START + 1);
  for (const [owner, other] of [[hub, peer], [peer, hub]] as const) {
    const before = accountOf(owner, other);
    const domain = before.state.domain;
    const identity = {
      ...domain, name: 'peer', entityId: other.id, signerId: other.signer, jurisdictionName: 'LateFrame',
      jurisdictionRef: getJurisdictionIdentityRef(domain),
    };
    const profile = { ...identity, runtimeId: other.signer, roleEvidence: verifiedGossipAccountRoleEvidence(other.id, true) };
    const plan = (chainId: number) => {
      env.state.eReplicas.set(`${owner.id}:${owner.signer}`, owner.replica);
      return planMeshBootstrapInputs(env, owner.replica, [], 0, [
        { identity: { ...identity, chainId }, meshIndex: 1, profile },
      ], []).creditInputs.flatMap(input => input.entityTxs ?? []).filter(tx => tx.type === 'profile-update');
    };
    expect(plan(domain.chainId + 1)).toEqual([]);
    const txs = plan(domain.chainId);
    const sample = () => buildPairHealth(env, owner.id, [identity])[0]?.testnetLink;
    expect(sample()).toBeUndefined();
    expect(txs).toEqual([consent(owner.id, other.id)]);
    expect(await local(env, owner, txs, START + 2)).toEqual([]);
    expect(before.publicPinned).toBeUndefined();
    expect(accountOf(owner, other).currentFrame).toEqual(before.currentFrame);
    expect(owner.replica.hankoWitness?.get(computeEntityProfileHash(owner.replica.state))?.type).toBe('profile');
    restart(owner, other);
    expect(accountOf(owner, other).publicPinned).toBe(true);
    expect(buildEntityProfileDescriptor(owner.replica.state).publicAccounts).toEqual([other.id]);
    expect(plan(domain.chainId)).toEqual([]);
    expect(sample()).toEqual({
      stackId: identity.jurisdictionRef, frameHash: before.currentFrame.stateHash, decimals: 8,
      collateral: '40000', ondelta: '20000', offdelta: '0', asOfMs: expect.any(Number),
    });
    expect(buildPairHealth(env, owner.id, [{ ...identity, jurisdictionRef: 'other' }])[0]?.testnetLink).toBeUndefined();
    stack.tokenRegistry.push(stack.tokenRegistry[0]!);
    expect(sample()).toBeUndefined();
    stack.tokenRegistry.pop();
    expect(accountOf(owner, other).state.deltas.get(1)?.offdelta).toEqual(before.state.deltas.get(1)?.offdelta);
  }
  expect(accountOf(hub, payer).publicPinned).toBeUndefined();
});
