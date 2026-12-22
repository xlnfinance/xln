import { describe, expect, test } from 'bun:test';

import {
  canonicalAccountJClaimTx,
  decideAccountJClaim,
  planAccountJClaimLocalAdmission,
  type AccountJClaimTx,
} from '../../../account/j-claims/pending';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
} from '../../../account/state/candidate-overlay';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { handleJEventClaim } from '../../../account/tx/handlers/j-events/claim';
import { validateAccountReplica } from '../../../account/validation/state-validation';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { hydrateAccountDocFromStorage } from '../../../node/storage/read/hydration';
import { projectPortableAccountDoc } from '../../../node/storage/read/projections';
import { validateStorageAccountDocValue } from '../../../node/storage/schema/schema-state-docs';
import { createEmptyEnv } from '../../../runtime';
import type { AccountReplica, AccountTx } from '../../../types/account';
import type { PendingAccountJClaim } from '../../../types/finance/account-j-claims';
import { entity, installJurisdictions, makeAccount, makeJurisdiction } from '../../helpers/cross-j';

const LEFT = entity('11');
const RIGHT = entity('22');
const jurisdiction = makeJurisdiction('pending-j-claims', 31_337, 'dd', 'ee');
const env = createEmptyEnv('pending-j-claims');
installJurisdictions(env, jurisdiction);

const claim = (jHeight: number, block = 'a', collateral = 0): AccountJClaimTx => canonicalAccountJClaimTx({
  type: 'j_event_claim',
  data: {
    jHeight,
    jBlockHash: `0x${block.repeat(64)}`,
    events: [{
      type: 'AccountSettled',
      data: {
        leftEntity: LEFT, rightEntity: RIGHT, tokenId: 1, leftReserve: '0', rightReserve: '0',
        collateral: String(collateral), ondelta: '0', nonce: 0,
      },
    }],
  },
});

/** Storage writes and reads the Account after every step: nothing may depend on live objects. */
const reload = (account: AccountReplica): AccountReplica => {
  const stored = decodeBuffer(encodeBuffer(projectPortableAccountDoc(account)));
  const restored = hydrateAccountDocFromStorage(validateStorageAccountDocValue(stored));
  expect(computeAccountStateRoot(restored.state)).toBe(computeAccountStateRoot(account.state));
  return restored;
};

const apply = (account: AccountReplica, tx: AccountJClaimTx, byLeft: boolean) => {
  const transition = beginAccountTransition(account);
  const result = handleJEventClaim(accountTransitionView(transition), tx, byLeft, LEFT, [], env.state);
  return { result, account: reload(result.ok ? commitAccountTransition(transition).account : account) };
};

const accepted = (account: AccountReplica, tx: AccountJClaimTx, byLeft: boolean): AccountReplica => {
  const next = apply(account, tx, byLeft);
  expect(next.result.ok).toBe(true);
  return next.account;
};

const genesis = (): AccountReplica => makeAccount(LEFT, RIGHT, {
  chainId: 31_337, depositoryAddress: jurisdiction.depositoryAddress,
});

describe('pending J claims', () => {
  test('a hundred pending heights survive retries, a conflict and finality in any order', () => {
    let account = genesis();
    for (let height = 100; height >= 1; height -= 1) account = accepted(account, claim(height), height % 2 === 0);
    expect(account.state.pendingJClaims.size).toBe(100);
    const root = computeAccountStateRoot(account.state);

    const retry = apply(account, claim(40), true);
    expect(retry.result).toMatchObject({ ok: true, events: ['ℹ️ j_event_claim idempotent'] });
    expect(computeAccountStateRoot(retry.account.state)).toBe(root);
    for (const byLeft of [true, false]) {
      const conflict = apply(account, claim(41, 'b'), byLeft);
      expect(conflict.result).toMatchObject({ ok: false, rejection: { message: 'ACCOUNT_J_CLAIM_RIGHT_CONFLICT:right:41' } });
      expect(computeAccountStateRoot(conflict.account.state)).toBe(root);
    }

    // Finality at 98 settles every claim up to it. Claims above it keep waiting.
    account = accepted(account, claim(98), false);
    expect(account.state.lastFinalizedJHeight).toBe(98);
    expect([...account.state.pendingJClaims.keys()].sort((a, b) => a - b)).toEqual([99, 100]);
    expect(apply(account, claim(97, 'c'), true).result)
      .toMatchObject({ ok: true, events: ['ℹ️ j_event_claim stale'] });

    account = accepted(account, claim(100), false);
    expect(account.state.pendingJClaims.size).toBe(0);
    expect(apply(account, claim(99, 'd'), true).result)
      .toMatchObject({ ok: true, events: ['ℹ️ j_event_claim stale'] });
    expect(() => claim(0)).toThrow('ACCOUNT_J_CLAIM_HEIGHT_INVALID:0');
    expect(() => claim(Number.MAX_SAFE_INTEGER + 1)).toThrow('ACCOUNT_J_CLAIM_HEIGHT_INVALID');
  });

  test('sides that report heights 10 and 11 in different order finalize both', () => {
    let account = genesis();
    account = accepted(account, claim(11, 'b', 11), true);
    account = accepted(account, claim(10, 'a', 10), true);
    account = accepted(account, claim(10, 'a', 10), false);
    expect(account.state.lastFinalizedJHeight).toBe(10);
    expect(account.state.deltas.get(1)?.collateral).toBe(10n);
    expect([...account.state.pendingJClaims.keys()]).toEqual([11]);
    account = accepted(account, claim(11, 'b', 11), false);
    expect(account.state.lastFinalizedJHeight).toBe(11);
    expect(account.state.deltas.get(1)?.collateral).toBe(11n);
    expect(account.state.pendingJClaims.size).toBe(0);
  });

  test('the same claims in another order give the same root', () => {
    const roots = [[3, 9, 256, 257], [257, 256, 9, 3]].map(heights => computeAccountStateRoot(
      heights.reduce((account, height) => accepted(account, claim(height), true), genesis()).state,
    ));
    expect(roots[0]).toBe(roots[1]!);
  });

  test('local admission: stale and own evidence repeat, peer evidence is confirmed, queue is compared', () => {
    let account = accepted(genesis(), claim(5), true);
    const plan = (tx: AccountJClaimTx, localIsLeft: boolean, queued: AccountTx[] = []) =>
      planAccountJClaimLocalAdmission(account.state, queued, tx, localIsLeft);
    expect(plan(claim(5), true)).toEqual({ verdict: 'duplicate' });
    expect(plan(claim(5), false)).toEqual({ verdict: 'admit' });
    expect(plan(claim(5, 'b'), true)).toEqual({ verdict: 'conflict', message: 'ACCOUNT_J_CLAIM_LEFT_CONFLICT:left:5' });
    expect(plan(claim(6), true, [claim(6)])).toEqual({ verdict: 'duplicate' });
    expect(plan(claim(6), true, [claim(6, 'b')])).toEqual({ verdict: 'conflict', message: 'ACCOUNT_J_CLAIM_QUEUED_CONFLICT:6' });
    account = accepted(account, claim(5), false);
    // A finalized height is stale before any evidence is compared.
    expect(plan(claim(5, 'b'), true)).toEqual({ verdict: 'duplicate' });
    expect(decideAccountJClaim(account.state, claim(6), false)).toMatchObject({ kind: 'pending' });
  });

  test('a corrupt stored claim stops the reader', () => {
    const valid: PendingAccountJClaim = {
      claimedByLeft: true, jBlockHash: `0x${'aa'.repeat(32)}`, eventsHash: `0x${'bb'.repeat(32)}`,
    };
    const load = (height: number, row: unknown) => () => {
      const account = genesis();
      account.state.lastFinalizedJHeight = 4;
      account.state.pendingJClaims = PersistentAccountStateMap.fromEntries(
        'pendingJClaims', [[height, row as PendingAccountJClaim]],
      );
      return validateAccountReplica(account);
    };
    expect(load(5, valid)).not.toThrow();
    expect(load(4, valid)).toThrow('is not above the finalized height');
    expect(load(5, { ...valid, claimedByLeft: 1 })).toThrow('claimedByLeft');
    expect(load(5, { ...valid, jBlockHash: `0x${'AA'.repeat(32)}` })).toThrow('jBlockHash');
    expect(load(5, { ...valid, side: 'left' })).toThrow();
  });
});
