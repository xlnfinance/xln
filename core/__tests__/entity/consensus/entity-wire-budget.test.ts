import { expect, test } from 'bun:test';

import { enableStrictScenario } from '../../../scenarios/harness/helpers';
import { LIMITS } from '../../../config/constants';
import { createEntityFrameWirePrefixMeter } from '../../../entity/consensus/frame';
import { fitMeasuredEntityPrefix } from '../../../entity/consensus/proposal/wire-prefix';
import { fitEntityProposalToWireBudget } from '../../../entity/consensus/proposal/wire-budget';
import type { EntityTx } from '../../../types/entity-tx';
import { entity, makeAccount, makeJurisdiction } from '../../helpers/cross-j';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';

test('wire fit rejects a required prefix longer than the proposal', async () => {
  await expect(fitEntityProposalToWireBudget({
    env: {} as never,
    replica: {} as never,
    proposalTxs: [],
    requiredPrefixCount: 1,
  })).rejects.toThrow('ENTITY_WIRE_FIT_REQUIRED_PREFIX_INVALID');
});

test('one retransmitted lock keeps the same observations down to the last fitting transaction', async () => {
  const board = createEntityProposalFixture('wire-retransmit');
  const { frame, proposer: { env, replica } } = await board.buildHonestProposal();
  const peer = entity('aa');
  const jurisdiction = makeJurisdiction('wire-retransmit', 31337, '33', '44');
  const account = makeAccount(replica.entityId, peer, {
    chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress!,
  });
  replica.state.config.jurisdiction = jurisdiction;
  replica.state.accounts = replica.state.accounts.updated(peer, account);
  // The fit runs before Account acceptance. Identical deliveries prepare one binding.
  const lock: EntityTx = { type: 'accountInput', data: {
    kind: 'ack_frame', fromEntityId: peer, toEntityId: replica.entityId,
    domain: account.state.domain, disputeConfig: account.state.disputeConfig,
    proposal: { frameHanko: entity('93'), frame: {
      height: 1, timestamp: env.state.timestamp, jHeight: 0,
      prevFrameHash: '', accountStateRoot: entity('91'), stateHash: entity('92'),
      accountTxs: [{ type: 'htlc_lock', data: {
        lockId: entity('81'), hashlock: entity('81'), tokenId: 1, amount: 10n,
        timelock: 101_000n, revealBeforeHeight: 100,
        envelope: { version: 'xln:htlc-opaque:aes-gcm', ciphertext: 'A'.repeat(64) },
      } }],
    } },
  } };
  const chat: EntityTx = { type: 'chatMessage', data: { timestamp: env.state.timestamp, message: 'queued' } };
  const proposalTxs: EntityTx[] = [lock, chat, structuredClone(lock), ...Array<EntityTx>(9_997).fill(chat)];
  expect(proposalTxs).toHaveLength(LIMITS.MAX_ENTITY_FRAME_TXS);
  const restore = enableStrictScenario(env, 'wire-retransmit');
  const { entityContext } = await fitEntityProposalToWireBudget({ env, replica, proposalTxs }).finally(restore);
  expect(entityContext.htlc.entries).toHaveLength(1);
  const meter = createEntityFrameWirePrefixMeter(proposalTxs);
  const measure = meter.forRest({
    prevFrameHash: frame.parentFrameHash, height: frame.height, timestamp: frame.timestamp, events: [],
    entityId: board.entityId, stateRoot: frame.stateRoot, authorityRoot: frame.authorityRoot, entityContext,
  });
  const input = {
    state: replica.state, txs: proposalTxs, entityContext, measure, txBytes: meter.txBytes,
    maxBytes: measure(1), requiredPrefixCount: 0,
  };
  for (const replayed of [false, true]) {
    expect(fitMeasuredEntityPrefix({ ...input, replayed })).toEqual({ count: 1, fits: true });
    const atomic = { ...input, replayed, txs: proposalTxs.slice(0, 4), requiredPrefixCount: 3 };
    expect(() => fitMeasuredEntityPrefix(atomic)).toThrow('ENTITY_REQUIRED_TX_PREFIX_UNFITTABLE:3');
    expect(fitMeasuredEntityPrefix({ ...atomic, maxBytes: measure(3) })).toEqual({ count: 3, fits: true });
  }
});
