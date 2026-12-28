import { expect, test } from 'bun:test';
import { x25519PublicKey, x25519RandomSecretKey } from '../../protocol/crypto/fast/fast-x25519';
import {
  clearSignerKeys,
  deriveSignerAddressSync,
  deriveSignerKeySync,
  getCachedSignerPrivateKey,
  registerSignerKey,
} from '../../account/crypto';
import {
  clearHtlcSecrets,
  decryptOpaqueHtlcBytes,
  encryptOpaqueHtlcBytes,
  isDecryptedOpaqueHtlcLayerPrimed,
} from '../../protocol/htlc/multi-recipient';
import { rejectFrozenAccountInput } from '../../entity/tx/handlers/account/frozen-input';
import { acceptsInboundAccountInput } from '../../account/consensus/dispute/policy';
import { resolveEffectiveCounterpartyDisputeProof } from '../../account/tx/handlers/j-events/finality';
import { readEntityFrameEvents } from '../../entity/frame-events';
import { buildBoardQuorumHanko } from '../../hanko/batch';
import { hashHankoBoardClaim, resolveHankoBoardDelays, verifyCanonicalHanko } from '../../hanko/claims';
import { classifyCounterProofRoute } from '../../entity/tx/handlers/dispute/start-hanko';
import { ethers, Wallet } from 'ethers';
import { handlePrepareDispute } from '../../entity/tx/handlers/dispute';
import { createEmptyEnv } from '../../runtime';
import type { AccountInput, AccountReplica } from '../../types/account';
import type { EntityState } from '../../entity/types';

const toHex32 = (bytes: Uint8Array): string =>
  `0x${Buffer.from(bytes).toString('hex')}`;

test('registerSignerKey isolates caller buffer and clearSignerKeys zeroes stored private key bytes', () => {
  const seed = 'wave4b2-signer-zeroization-test';
  const env = createEmptyEnv(seed);
  const signerId = deriveSignerAddressSync(seed, 'extra').toLowerCase();
  const callerKey = new Uint8Array(deriveSignerKeySync(seed, 'extra'));
  const expectedFirstByte = callerKey[0];

  registerSignerKey(env, signerId, callerKey);
  callerKey.fill(0xff);

  const stored = getCachedSignerPrivateKey(env, signerId);
  expect(stored).not.toBeNull();
  expect(stored).not.toBe(callerKey);
  expect(stored?.[0]).toBe(expectedFirstByte);

  // Idempotent re-registration preserves the exact stored buffer (no unzeroed copy leak).
  registerSignerKey(env, signerId, new Uint8Array(deriveSignerKeySync(seed, 'extra')));
  expect(getCachedSignerPrivateKey(env, signerId)).toBe(stored);

  clearSignerKeys(env);
  expect(stored?.every(byte => byte === 0)).toBe(true);
  expect(getCachedSignerPrivateKey(env, signerId)).toBeNull();
});

test('clearHtlcSecrets clears cached layer plaintexts cleanly', () => {
  const recipientPriv = x25519RandomSecretKey();
  const recipientPub = x25519PublicKey(recipientPriv);
  const ephemeralPriv = x25519RandomSecretKey();
  const contextHash = `0x${'ab'.repeat(32)}`;
  const plaintext = new Uint8Array([1, 2, 3, 4, 5]);
  const encrypted = encryptOpaqueHtlcBytes(
    plaintext,
    toHex32(recipientPub),
    contextHash,
    toHex32(ephemeralPriv),
  );
  const decrypted1 = decryptOpaqueHtlcBytes(
    encrypted,
    toHex32(recipientPub),
    toHex32(recipientPriv),
    contextHash,
  );
  expect(decrypted1).toEqual(plaintext);
  expect(isDecryptedOpaqueHtlcLayerPrimed(encrypted, toHex32(recipientPub), contextHash)).toBe(true);
  clearHtlcSecrets();
  expect(isDecryptedOpaqueHtlcLayerPrimed(encrypted, toHex32(recipientPub), contextHash)).toBe(false);
  // Decrypt still succeeds after cache wipe (re-derives cleanly from key + ciphertext).
  const decrypted2 = decryptOpaqueHtlcBytes(
    encrypted,
    toHex32(recipientPub),
    toHex32(recipientPriv),
    contextHash,
  );
  expect(decrypted2).toEqual(plaintext);
  clearHtlcSecrets();
});

test('rejectFrozenAccountInput allows board_hanko_refresh only during dispute_preparing without activeDispute', () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const counterpartyId = `0x${'22'.repeat(32)}`;
  const state = {
    entityId,
    timestamp: 1_700_000_000_000,
    messages: [] as string[],
  } as unknown as EntityState;

  const refreshInput: AccountInput = {
    kind: 'board_hanko_refresh',
    fromEntityId: counterpartyId,
    toEntityId: entityId,
    boardHankoRefresh: {
      boardEpoch: 1,
      height: 1,
      frameHash: `0x${'aa'.repeat(32)}`,
      frameHanko: `0x${'bb'.repeat(65)}`,
    },
  } as unknown as AccountInput;

  const preparingAccount = {
    status: 'dispute_preparing',
    activeDispute: undefined,
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  expect(acceptsInboundAccountInput(preparingAccount, refreshInput)).toBe(true);
  expect(rejectFrozenAccountInput(state, preparingAccount, refreshInput, counterpartyId)).toBe(false);

  const disputedAccount = {
    status: 'disputed',
    activeDispute: {
      starterEntityId: counterpartyId,
      initialProofbodyHash: `0x${'00'.repeat(32)}`,
      initialNonce: 1,
      initialProposerIsLeft: false,
      disputeStartTimestamp: 1_700_000_000,
      disputeTimeout: 1_700_000_100,
      leftResponseSeconds: 50,
      rightResponseSeconds: 50,
      jNonce: 1,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofbodyHash: `0x${'00'.repeat(32)}`,
      observedBlockNumber: 1,
    },
  } as unknown as AccountReplica;
  expect(acceptsInboundAccountInput(disputedAccount, refreshInput)).toBe(false);
  expect(rejectFrozenAccountInput(state, disputedAccount, refreshInput, counterpartyId)).toBe(true);
});

test('handlePrepareDispute keeps account active when stored peer dispute Hanko is invalid/expired', async () => {
  const seed = 'wave4b2-prepare-dispute-skip';
  const env = createEmptyEnv(seed);
  const entityId = `0x${'11'.repeat(32)}`;
  const counterpartyId = `0x${'22'.repeat(32)}`;
  const account = {
    status: 'active',
    activeDispute: undefined,
    counterpartyDisputeProofHanko: `0x${'cc'.repeat(65)}`,
    counterpartyDisputeProofBodyHash: `0x${'dd'.repeat(32)}`,
    counterpartyDisputeProofNonce: 1,
    counterpartyDisputeProofProposerIsLeft: false,
    proofHeader: { fromEntity: entityId, toEntity: counterpartyId },
    state: {
      leftEntity: entityId,
      rightEntity: counterpartyId,
      swapOffers: new Map(),
      locks: new Map(),
      deltas: new Map(),
      pendingPulls: new Map(),
      watchSeed: `0x${'00'.repeat(32)}`,
    },
  } as unknown as AccountReplica;
  const entityState = {
    entityId,
    timestamp: 1_700_000_000_000,
    accounts: new Map([[counterpartyId, account]]),
    messages: [] as string[],
    config: { jurisdiction: { depositoryAddress: `0x${'33'.repeat(20)}`, chainId: 31337 } },
  } as unknown as EntityState;

  const result = await handlePrepareDispute(
    entityState,
    { type: 'prepareDispute', data: { counterpartyEntityId: counterpartyId } },
    env,
    [],
    true,
  );
  expect(result.newState.accounts.get(counterpartyId)?.status).toBe('active');
  const events = readEntityFrameEvents(result.newState);
  expect(events.some(event => event.type === 'status' && event.message.includes('waiting for board refresh'))).toBe(true);
});

test('buildBoardQuorumHanko orders validators canonically with compareStableText regardless of input order', () => {
  const wA = new Wallet(`0x${'01'.repeat(32)}`);
  const wB = new Wallet(`0x${'02'.repeat(32)}`);
  const wC = new Wallet(`0x${'03'.repeat(32)}`);
  const sorted = [wA, wB, wC].sort((x, y) => x.address.toLowerCase() < y.address.toLowerCase() ? -1 : 1);
  const validators = sorted.map(w => w.address.toLowerCase());
  const shares = Object.fromEntries(validators.map(v => [v, 1n]));
  const entityId = hashHankoBoardClaim({
    entityId: `0x${'00'.repeat(32)}`,
    members: validators.map(v => ({ entityId: ethers.zeroPadValue(v, 32).toLowerCase() as `0x${string}`, weight: 1n })),
    threshold: 2n,
    delays: resolveHankoBoardDelays(),
  });
  const [w0, , w2] = sorted;
  if (!w0 || !w2) throw new Error('EXPECTED_THREE_WALLETS');
  const digest = `0x${'77'.repeat(32)}`;
  const hanko1 = buildBoardQuorumHanko({
    entityId,
    hash: digest,
    validators,
    shares,
    threshold: 2n,
    privateKeysByAddress: new Map([
      [w0.address, w0.privateKey],
      [w2.address, w2.privateKey],
    ]),
  });
  const hanko2 = buildBoardQuorumHanko({
    entityId,
    hash: digest,
    validators,
    shares,
    threshold: 2n,
    privateKeysByAddress: new Map([
      [w2.address.toUpperCase(), w2.privateKey],
      [w0.address, w0.privateKey],
    ]),
  });
  expect(hanko1).toBe(hanko2);
  expect(verifyCanonicalHanko({ hanko: hanko1 as `0x${string}`, digest, expectedTargetEntityId: entityId }).targetEntityId.toLowerCase()).toBe(entityId);
});

test('resolveEffectiveCounterpartyDisputeProof prefers higher-nonce postSettlementDisputeProof', () => {
  const account = {
    counterpartyDisputeProofHanko: `0x${'11'.repeat(65)}`,
    counterpartyDisputeProofNonce: 3,
    counterpartyDisputeProofProposerIsLeft: false,
    counterpartyDisputeProofBodyHash: `0x${'aa'.repeat(32)}`,
    counterpartyDisputeHash: `0x${'bb'.repeat(32)}`,
    state: {
      leftEntity: `0x${'01'.repeat(32)}`,
      rightEntity: `0x${'02'.repeat(32)}`,
      settlementWorkspace: {
        postSettlementDisputeProof: {
          nonce: 4,
          proposerIsLeft: true,
          proofBodyHash: `0x${'cc'.repeat(32)}`,
          disputeHash: `0x${'dd'.repeat(32)}`,
          rightHanko: `0x${'22'.repeat(65)}`,
        },
      },
    },
    proofHeader: { fromEntity: `0x${'01'.repeat(32)}`, toEntity: `0x${'02'.repeat(32)}` },
  } as unknown as AccountReplica;
  const effective = resolveEffectiveCounterpartyDisputeProof(account);
  expect(effective.nonce).toBe(4);
  expect(effective.hanko).toBe(`0x${'22'.repeat(65)}`);
  expect(effective.proofBodyHash).toBe(`0x${'cc'.repeat(32)}`);
});

test('classifyCounterProofRoute sends stale reveal-free counter-proof through counterDisputes', () => {
  const seed = 'wave4b2-counter-route-test';
  const env = createEmptyEnv(seed);
  const entityId = `0x${'11'.repeat(32)}`;
  const counterpartyId = `0x${'22'.repeat(32)}`;
  const account = {
    state: {
      leftEntity: entityId,
      rightEntity: counterpartyId,
      watchSeed: `0x${'00'.repeat(32)}`,
    },
  } as unknown as AccountReplica;
  const state = {
    entityId,
    timestamp: 1_700_000_000_000,
    config: { jurisdiction: { depositoryAddress: `0x${'33'.repeat(20)}`, chainId: 31337 } },
  } as unknown as EntityState;
  const clauseEvaluator = `0x${'44'.repeat(20)}`;
  const selection = {
    shouldUseCounterProof: true,
    finalNonce: 5,
    proposerIsLeft: false,
    finalProofbody: {
      watchSeed: `0x${'00'.repeat(32)}`,
      leftResponseSeconds: 60,
      rightResponseSeconds: 60,
      offdeltas: [],
      tokenIds: [],
      transformers: [],
    },
    finalProofbodyHash: `0x${'55'.repeat(32)}`,
    finalizeSig: `0x${'66'.repeat(65)}`,
  } as unknown as Parameters<typeof classifyCounterProofRoute>[3];
  expect(classifyCounterProofRoute(state, account, counterpartyId, selection, env, clauseEvaluator).needsCounterLockBeforeT).toBe(true);
});
