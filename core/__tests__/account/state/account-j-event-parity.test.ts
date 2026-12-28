import { describe, expect, test } from 'bun:test';

import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
} from '../../../account/state/candidate-overlay';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { accountTxFrameDigest } from '../../../account/consensus/frame/hash';
import { handleJEventClaim } from '../../../account/tx/handlers/j-events/claim';
import { ACCOUNT_TX_REJECTION_CODES } from '../../../account/tx/apply-types';
import { canonicalAccountJClaimTx } from '../../../account/j-claims/pending';
import { mergeJEventClaimOps } from '../../../entity/tx/j-events-account';
import type { AccountTxTarget } from '../../../entity/tx/handlers/account';
import { createEmptyEnv } from '../../../runtime';
import type { AccountReplica, AccountTx } from '../../../types/account';
import type { RuntimeReplica } from '../../../runtime/types';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { createDefaultDelta } from '../../../account/state/delta';
import { buildAccountProofBody } from '../../../protocol/dispute/proof-builder';

const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;
const BLOCK_HASH = `0x${'33'.repeat(32)}`;
const DOMAIN = { chainId: 31337, depositoryAddress: `0x${'44'.repeat(20)}` };

const settledEvent: JurisdictionEvent = {
  type: 'AccountSettled',
  data: {
    leftEntity: LEFT,
    rightEntity: RIGHT,
    tokenId: 1,
    leftReserve: '0',
    rightReserve: '0',
    collateral: '125',
    ondelta: '7',
    nonce: 3,
  },
};

const machine = (): AccountReplica => ({
  state: {
    leftEntity: LEFT,
    rightEntity: RIGHT,
    domain: DOMAIN,
    watchSeed: `0x${'55'.repeat(32)}`,
    deltas: PersistentAccountStateMap.fromEntries('deltas', [[1, createDefaultDelta(1)]]),
    locks: PersistentAccountStateMap.empty('locks'),
    swapOffers: PersistentAccountStateMap.empty('swapOffers'),
    pendingJClaims: PersistentAccountStateMap.empty('pendingJClaims'),
    lastFinalizedJHeight: 0,
    disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    jNonce: 0,
    requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
    requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
  },
  status: 'active',
  mempool: [],
  currentFrame: {} as never,
  currentHeight: 0,
  rollbackCount: 0,
  proofHeader: { fromEntity: LEFT, toEntity: RIGHT, nextProofNonce: 1 },
  pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
  shadow: { rebalance: {
    policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
    submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
  } },
} as AccountReplica);

const env = (): RuntimeReplica => {
  const value = createEmptyEnv('account-j-parity');
  value.state.jReplicas.set('account-j-parity', {
    name: 'account-j-parity',
    chainId: DOMAIN.chainId,
    depositoryAddress: DOMAIN.depositoryAddress,
    contracts: {
      depository: DOMAIN.depositoryAddress,
      entityRegistry: `0x${'77'.repeat(20)}`,
      account: `0x${'88'.repeat(20)}`,
      clauseEvaluator: `0x${'99'.repeat(20)}`,
    },
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
  });
  value.state.eReplicas.set('left-validator', {
    entityId: LEFT,
    signerId: `0x${'66'.repeat(20)}`,
    entityEncPubKey: '',
    state: {
      entityId: LEFT,
      config: {
        jurisdiction: {
          chainId: DOMAIN.chainId,
          depositoryAddress: DOMAIN.depositoryAddress,
          entityRegistryAddress: `0x${'77'.repeat(20)}`,
        },
      },
    },
  } as never);
  return value;
};

const rawClaim = (): Extract<AccountTx, { type: 'j_event_claim' }> => ({
  type: 'j_event_claim',
  data: { jHeight: 7, jBlockHash: BLOCK_HASH, events: [settledEvent] },
});

describe('account J-event validate/commit parity', () => {
  test.each([true, false])('unsolicited custody cannot add proof assets; includes normal funding: %s', includeAdmitted => {
    const runtime = env();
    let account = machine();
    const transformer = `0x${'99'.repeat(20)}`;
    const beforeProof = buildAccountProofBody(account, transformer).proofBodyHash;
    const claim = rawClaim();
    // A real R2C receipt does not advance the Account nonce. The first row is
    // the already agreed asset; the other 127 are unsolicited company shares.
    claim.data.events = Array.from({ length: includeAdmitted ? 128 : 127 }, (_, index) => ({
      type: 'AccountSettled',
      data: { ...settledEvent.data, tokenId: index + (includeAdmitted ? 1 : 2), nonce: 0 },
      logIndex: index,
    }));
    for (const byLeft of [true, false]) {
      const transition = beginAccountTransition(account);
      const draft = accountTransitionView(transition);
      expect(handleJEventClaim(draft, canonicalAccountJClaimTx(claim), byLeft, LEFT, runtime.state).ok).toBe(true);
      account = commitAccountTransition(transition).account;
    }
    expect(account.state.deltas.size).toBe(1);
    expect(account.state.deltas.get(1)?.collateral).toBe(includeAdmitted ? 125n : 0n);
    expect(account.state.deltas.get(1)?.ondelta).toBe(includeAdmitted ? 7n : 0n);
    expect(account.state.jNonce).toBe(0);
    expect(account.state.lastFinalizedJHeight).toBe(7);
    expect(buildAccountProofBody(account, transformer).proofBodyHash).toBe(beforeProof);
  });

  test('validation and commit apply the second claim once and to the same root', () => {
    const runtime = env();
    const claim = canonicalAccountJClaimTx(rawClaim());
    const live = machine();
    const firstTransition = beginAccountTransition(live);
    expect(handleJEventClaim(accountTransitionView(firstTransition), claim, true, LEFT, runtime.state).ok).toBe(true);
    expect(live.state.pendingJClaims.size).toBe(0);
    const initial = commitAccountTransition(firstTransition).account;
    expect([...initial.state.pendingJClaims.keys()]).toEqual([7]);

    const [validation, commit] = [0, 1].map(() => {
      const transition = beginAccountTransition(initial);
      expect(handleJEventClaim(accountTransitionView(transition), claim, false, LEFT, runtime.state).ok).toBe(true);
      return commitAccountTransition(transition).account;
    });
    if (!validation || !commit) throw new Error('ACCOUNT_J_PARITY_REPLAY_MISSING');
    expect(initial.state.lastFinalizedJHeight).toBe(0);
    expect(initial.state.pendingJClaims.size).toBe(1);
    expect(computeAccountStateRoot(validation.state)).toBe(computeAccountStateRoot(commit.state));
    expect(validation.state.lastFinalizedJHeight).toBe(7);
    expect(validation.state.deltas.get(1)).toEqual(commit.state.deltas.get(1));
    expect(validation.state.pendingJClaims.size).toBe(0);
  });

  test('each side learns what a settlement on the chain added to its own share, once both sides agree', () => {
    const runtime = env();
    const txHash = `0x${'ab'.repeat(32)}`;
    // 125 came in, and 7 of it for the left side.
    const claim = canonicalAccountJClaimTx({ ...rawClaim(), data: { ...rawClaim().data, events: [{ ...settledEvent, transactionHash: txHash }] } });
    for (const [owner, peer, amount] of [[LEFT, RIGHT, 7n], [RIGHT, LEFT, 118n]] as const) {
      let account = machine();
      const received = [true, false].map(byLeft => {
        const transition = beginAccountTransition(account);
        const result = handleJEventClaim(accountTransitionView(transition), claim, byLeft, owner, runtime.state);
        expect(result.ok).toBe(true);
        const effects = result.candidateEffects ?? [];
        account = commitAccountTransition(transition).account;
        return effects.flatMap(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'AccountReceived' ? [effect.data] : []);
      });
      expect(received).toEqual([[], [{ entityId: owner, counterpartyId: peer, tokenId: 1, amount, txHash }]]);
    }
  });

  test('who asked for collateral learns what the other side locked, also when it comes in two parts', () => {
    const runtime = env();
    const lock = (jHeight: number, collateral: string, byte: string) => canonicalAccountJClaimTx({
      type: 'j_event_claim',
      data: { jHeight, jBlockHash: BLOCK_HASH, events: [{
        ...settledEvent, transactionHash: `0x${byte.repeat(32)}`, data: { ...settledEvent.data, collateral, ondelta: '0', nonce: 0 },
      } as JurisdictionEvent] },
    });
    const lockedFor = (owner: string) => {
      let account = machine();
      account.state.requestedRebalance = PersistentAccountStateMap.fromEntries('requestedRebalance', [[1, 125n]]);
      account.state.requestedRebalanceFeeState = PersistentAccountStateMap.fromEntries('requestedRebalanceFeeState', [[1, {
        requestId: 'rebalance:left:1:4', feeTokenId: 1, feePaidUpfront: 1n, requestedAmount: 125n, policyVersion: 1, requestedAt: 1, requestedByLeft: true,
      }]]);
      return [lock(7, '100', 'a7'), lock(8, '140', 'a8'), lock(9, '150', 'a9')].flatMap(claim => [true, false].flatMap(byLeft => {
        const transition = beginAccountTransition(account);
        const result = handleJEventClaim(accountTransitionView(transition), claim, byLeft, owner, runtime.state);
        expect(result.ok).toBe(true);
        const effects = result.candidateEffects ?? [];
        account = commitAccountTransition(transition).account;
        return effects.flatMap(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'CollateralLocked' ? [effect.data] : []);
      }));
    };
    const locked = { entityId: LEFT, counterpartyId: RIGHT, requestId: 'rebalance:left:1:4', tokenId: 1 };
    // Each record names all that is locked for this request so far. The 15 above the request, and what comes later, belong to nobody's request.
    expect(lockedFor(LEFT)).toEqual([
      { ...locked, amount: 100n, txHash: `0x${'a7'.repeat(32)}` },
      { ...locked, amount: 125n, txHash: `0x${'a8'.repeat(32)}` },
    ]);
    expect(lockedFor(RIGHT)).toEqual([]);
  });

  // The same golden values are asserted by rscore/crates/engine/tests/j_event_claim_parity.rs.
  test('claims, retention and finality commit the same bytes as Rust', () => {
    const runtime = env();
    let account = machine();
    const at = (jHeight: number) => canonicalAccountJClaimTx({ ...rawClaim(), data: { ...rawClaim().data, jHeight } });
    const apply = (jHeight: number, byLeft: boolean): void => {
      const transition = beginAccountTransition(account);
      expect(handleJEventClaim(accountTransitionView(transition), at(jHeight), byLeft, LEFT, runtime.state).ok).toBe(true);
      account = commitAccountTransition(transition).account;
    };
    const claimsRoot = (): string => (account.state.pendingJClaims as PersistentAccountStateMap<number, unknown>).rootHash();
    expect(accountTxFrameDigest(at(7))).toBe('0x9fe8e776080807aca5d80cfc3836b1b7ab229b09fea7c3d8d0abdec2b2ee1369');
    apply(300, true);
    apply(2, false);
    apply(5, true);
    expect(claimsRoot()).toBe('0x4a3eddaa05caf1c212130887fc86e762981d31d9bbc6fdd33494cecb4db4b5e8');
    expect(computeAccountStateRoot(account.state)).toBe('0x93fb22fa94c7ac44d2520dcb74a1a90a6ce3eff92745de068e1999b93a245a1d');
    apply(5, false);
    expect([...account.state.pendingJClaims.keys()]).toEqual([300]);
    expect(claimsRoot()).toBe('0xd526ceb6ca073c5289a2da4902b207ef8fdb36b0cc5573a37a6e5ec5107d5092');
    expect(computeAccountStateRoot(account.state)).toBe('0x724421d56768eff06b9b9b691fa86381a85596eed8119aa70c22d1212cc6b338');
  });

  test('keeps exact retries idempotent and rejects a conflicting claim without mutation', () => {
    const runtime = env();
    const account = accountTransitionView(beginAccountTransition(machine()));
    const apply = (tx: Extract<AccountTx, { type: 'j_event_claim' }>) =>
      handleJEventClaim(account, canonicalAccountJClaimTx(tx), true, LEFT, runtime.state);
    expect(apply(rawClaim()).ok).toBe(true);
    const pending = [...account.state.pendingJClaims.entries()];

    expect(apply(rawClaim()))
      .toMatchObject({ ok: true, outcome: 'applied', events: ['ℹ️ j_event_claim idempotent'] });
    expect([...account.state.pendingJClaims.entries()]).toEqual(pending);

    const conflict = rawClaim();
    conflict.data.events = [{ ...settledEvent, data: { ...settledEvent.data, collateral: '126' } } as JurisdictionEvent];
    expect(apply(conflict)).toEqual({
      ok: false,
      events: [],
      rejection: {
        kind: 'validation',
        code: ACCOUNT_TX_REJECTION_CODES.validation,
        message: 'ACCOUNT_J_CLAIM_LEFT_CONFLICT:left:7',
      },
    });
    expect([...account.state.pendingJClaims.entries()]).toEqual(pending);
  });

  test('a claim that is not in its canonical spelling is rejected alone', () => {
    const runtime = env();
    const account = accountTransitionView(beginAccountTransition(machine()));
    const upper = rawClaim();
    upper.data.jBlockHash = `0x${'AB'.repeat(32)}`;
    const later = { ...settledEvent, logIndex: 2 } as JurisdictionEvent;
    const earlier = { ...settledEvent, logIndex: 1 } as JurisdictionEvent;
    const reordered = rawClaim();
    reordered.data.events = [later, earlier];
    for (const tx of [upper, reordered]) {
      expect(handleJEventClaim(account, tx, true, LEFT, runtime.state)).toMatchObject({
        ok: false,
        rejection: { message: 'ACCOUNT_J_CLAIM_NOT_CANONICAL:7' },
      });
    }
    expect(account.state.pendingJClaims.size).toBe(0);
  });

  test('orders claims by account and height without moving unrelated account operations', () => {
    const claim = (jHeight: number): AccountTxTarget => ({
      accountId: RIGHT,
      tx: {
        ...rawClaim(),
        data: {
          ...rawClaim().data,
          jHeight,
          jBlockHash: `0x${jHeight.toString(16).padStart(64, '0')}`,
        },
      },
    });
    const unrelated: AccountTxTarget = {
      accountId: RIGHT,
      tx: { type: 'add_delta', data: { tokenId: 1 } },
    };
    const ops = [claim(9), unrelated, claim(2), claim(5)];

    mergeJEventClaimOps(ops);

    expect(ops[1]).toBe(unrelated);
    expect(ops.filter((op) => op.tx.type === 'j_event_claim').map((op) => (
      op.tx.type === 'j_event_claim' ? op.tx.data.jHeight : -1
    ))).toEqual([2, 5, 9]);
  });
});
