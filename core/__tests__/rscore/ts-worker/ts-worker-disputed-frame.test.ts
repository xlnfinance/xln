import { describe, expect, test } from 'bun:test';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { runAccountAuthorityEntityStage } from '../../../entity/consensus/account/execution-stage';
import { applyEntityFrame } from '../../../entity/consensus/frame/application';
import { materializeEntityInfraContext } from '../../../entity/consensus/proposal/infra-context';
import { generateLazyEntityId } from '../../../entity/factory';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { signEntityHashes } from '../../../hanko/signing';
import { createEmptyEnv } from '../../../runtime';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { createJReplica } from '../../../scenarios/harness/boot';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import type { AccountInput, AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import {
  addReplica,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
} from '../../helpers/cross-j';

const SEED = 'ts-worker-disputed-frame';
const SECRET = `0x${'42'.repeat(32)}`;
const JURISDICTION = makeJurisdiction('worker-disputed-frame', 31_337, 'dd', 'ee');

/** A really signed peer frame whose only tx can never replay. */
const UNKNOWN_OFFER: AccountTx[] = [{ type: 'swap_cancel_request', data: { offerId: 'never-existed' } }];
const runDisputedFrame = async (workers: number, peerIsKnown: boolean, accountTxs = UNKNOWN_OFFER) => {
  const env = createEmptyEnv(SEED);
  env.quietRuntimeLogs = true;
  env.infrastructure = { ...env.infrastructure, observeOnlineEntityIds: () => new Set() };
  env.state.timestamp = 1_000;
  const jReplica = createJReplica(env, JURISDICTION.name, JURISDICTION.depositoryAddress);
  jReplica.chainId = JURISDICTION.chainId;
  jReplica.contracts = {
    ...jReplica.contracts,
    depository: JURISDICTION.depositoryAddress,
    entityRegistry: JURISDICTION.entityRegistryAddress,
    account: `0x${'98'.repeat(20)}`,
    clauseEvaluator: `0x${'99'.repeat(20)}`,
  };
  const register = (label: string) => {
    const signerId = deriveSignerAddressSync(SEED, label).toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(SEED, label));
    return { signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
  };
  const hub = register('hub');
  const peer = register('peer');
  const state = makeState(hub.entityId, hub.signerId, JURISDICTION);
  state.profile.isHub = true;
  addReplica(env, state, hub.signerId);

  const template = makeAccount(peer.entityId, hub.entityId, JURISDICTION);
  if (peerIsKnown) {
    const account = makeAccount(hub.entityId, peer.entityId, JURISDICTION);
    account.currentHeight = 1;
    account.currentFrame = { ...account.currentFrame, height: 1, timestamp: 1, prevFrameHash: 'genesis' };
    account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
    account.currentFrame.stateHash = computeFrameHash(account.currentFrame);
    template.currentFrame = account.currentFrame;
    // The peer signed this page, so the refused frame can start a dispute with it.
    const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(env.state, account);
    const domain = { chainId: 31_337n, depositoryAddress: JURISDICTION.depositoryAddress };
    const disputeHash = createDisputeProofHashWithNonce(account.state, proofBodyHash, domain, 1, false);
    account.counterpartyDisputeProofNonce = 1;
    account.counterpartyDisputeProofBodyHash = proofBodyHash;
    account.counterpartyDisputeHash = disputeHash;
    account.counterpartyDisputeProofProposerIsLeft = false;
    const [disputeHanko] = await signEntityHashes(env, peer.entityId, peer.signerId, [disputeHash]);
    if (!disputeHanko) throw new Error('DISPUTED_FRAME_PEER_PROOF_MISSING');
    account.counterpartyDisputeProofHanko = disputeHanko;
    openWritableEntityAccounts(state).set(peer.entityId, account);
  }
  const frame = {
    height: peerIsKnown ? 2 : 1,
    timestamp: 1_000,
    jHeight: 0,
    accountTxs,
    prevFrameHash: peerIsKnown ? template.currentFrame.stateHash : 'genesis',
    accountStateRoot: computeAccountStateRoot(template.state),
    stateHash: '',
  };
  frame.stateHash = computeFrameHash(frame);
  const [frameHanko] = await signEntityHashes(env, peer.entityId, peer.signerId, [frame.stateHash]);
  if (!frameHanko) throw new Error('DISPUTED_FRAME_HANKO_MISSING');
  const input: AccountInput = {
    kind: 'ack_frame',
    fromEntityId: peer.entityId,
    toEntityId: hub.entityId,
    domain: { ...template.state.domain },
    disputeConfig: peerIsKnown
      ? { ...template.state.disputeConfig }
      : { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
    watchSeed: template.state.watchSeed,
    proposal: { frame, frameHanko },
  };

  const txs: EntityTx[] = [{ type: 'accountInput', data: input }];
  const replica = env.state.eReplicas.get(`${hub.entityId}:${hub.signerId}`);
  if (!replica) throw new Error('DISPUTED_FRAME_REPLICA_MISSING');
  const context = await materializeEntityInfraContext(env, replica, txs, { usePersistedReplayContext: true });
  const apply = () => applyEntityFrame(env, state, context, txs, 1_000);
  const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : undefined;
  if (authority) {
    env.accountAuthorityEntityStageProvider = authority.provider;
    env.accountAuthorityExecutionMode = 'cutover';
  }
  try {
    const { newState } = await runAccountAuthorityEntityStage(env, authority
      ? {
          ownerEntityId: hub.entityId,
          ownerSignerId: hub.signerId,
          provider: authority.provider,
          occurrence: { kind: 'runtime-input', inputIndex: 0 },
          deferProposal: false,
        }
      : null, apply);
    return { root: newState.accounts.rootHash(), account: newState.accounts.get(peer.entityId), frame };
  } finally {
    await authority?.close();
  }
};

describe('a peer frame that fails replay has one result for every worker count', () => {
  test('the signed frame is kept as dispute evidence in the Account leaf', async () => {
    const inline = await runDisputedFrame(0, true);
    expect(inline.account?.status).toBe('disputed');
    expect(inline.account?.shadow.rejectedFrameEvidence?.frame.stateHash).toBe(inline.frame.stateHash);
    for (const workers of [1, 4]) {
      const { root, account } = await runDisputedFrame(workers, true);
      expect(account?.shadow.rejectedFrameEvidence).toEqual(inline.account?.shadow.rejectedFrameEvidence);
      expect(root).toBe(inline.root);
    }
  });

  // A stranger needs only a key to send this. Before the typed reject the worker
  // kept an Account that the Entity never created, and the Hub halted.
  // A lock too close to its deadline, resolved in the same frame, is refused by
  // our clock before replay and must end the same way.
  const hashlock = hashHtlcSecret(SECRET);
  const lateSecret: AccountTx[] = [
    {
      type: 'htlc_lock',
      data: { lockId: hashlock, hashlock, timelock: 2_000n, revealBeforeHeight: 10, amount: 10n, tokenId: 1 },
    },
    { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret: SECRET } },
  ];
  test.each([
    ['fails replay', UNKNOWN_OFFER, 'ACCOUNT_INPUT_FRAME_GENESIS_INVALID'],
    ['misses a deadline', lateSecret, 'ACCOUNT_INPUT_FRAME_DEADLINE_INVALID:HTLC_SECRET_REVEALED_BY_PAYER'],
  ])("a stranger's first frame that %s is a typed reject", async (_label, accountTxs, code) => {
    for (const workers of [0, 1, 4]) {
      const error = await runDisputedFrame(workers, false, accountTxs).then(() => undefined, (thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(MalformedEntityFrameInputError);
      expect(String(error)).toContain(code);
    }
  });
});
