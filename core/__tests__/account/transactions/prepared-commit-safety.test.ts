import { expect, test } from 'bun:test';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import {
  preparedCommitKey,
  preparedCommitLeavesPrivateStateUntouched,
  rememberPreparedProposalCommit,
  takePreparedProposalCommit,
} from '../../../account/consensus/proposal/prepared-commit';
import { accountDisputeGasCharge, disputeGasCharge } from '../../../account/validation/dispute-gas-budget';
import { createDefaultDelta } from '../../../account/state/delta';
import { createCreditorPolicyHooks } from '../../../account/credit-policy/worker-snapshot';
import { entity, makeAccount, putTestAccountDelta } from '../../helpers/cross-j';

const LEFT = entity('11');
const RIGHT = entity('22');

test('preparedCommitLeavesPrivateStateUntouched accepts shell-copied proofHeader but rejects mutated nextProofNonce', () => {
  const base = makeAccount(LEFT, RIGHT);
  const unchanged = forkAccountReplicaShell(base);
  expect(unchanged.proofHeader).not.toBe(base.proofHeader);
  expect(preparedCommitLeavesPrivateStateUntouched(base, unchanged)).toBe(true);

  const mutated = forkAccountReplicaShell(base);
  mutated.proofHeader.nextProofNonce += 1n;
  expect(preparedCommitLeavesPrivateStateUntouched(base, mutated)).toBe(false);
});

test('takePreparedProposalCommit hits on cold H=0 state and misses if account status transitioned to dispute_pending', () => {
  const account = makeAccount(LEFT, RIGHT);
  const stateHash = '0x' + 'aa'.repeat(32);
  const key = preparedCommitKey(account, stateHash);
  const baseRoot = computeAccountStateRoot(account.state);

  // Cold hit with matching status.
  rememberPreparedProposalCommit(key, {
    baseRoot,
    baseStatus: account.status,
    state: account.state,
    accountStateRoot: baseRoot,
    candidateEffects: [],
    timedOutHashlocks: [],
  });
  expect(takePreparedProposalCommit(key, account.state, account.status)?.baseRoot).toBe(baseRoot);

  // Refuse cache hit after dispute freeze even when bilateral AccountState is unchanged.
  rememberPreparedProposalCommit(key, {
    baseRoot,
    baseStatus: 'active',
    state: account.state,
    accountStateRoot: baseRoot,
    candidateEffects: [],
    timedOutHashlocks: [],
  });
  expect(takePreparedProposalCommit(key, account.state, 'dispute_pending')).toBeUndefined();
});

test('accountDisputeGasCharge uses sound O(1) upper bound <= 5M and exact scan above 5M', () => {
  const small = makeAccount(LEFT, RIGHT);
  // T=1, C=0 -> UB = 3_200_000 <= 5_000_000
  expect(accountDisputeGasCharge(small.state)).toBe(disputeGasCharge(1, 0, 0));

  // Add 10 more tokens -> T=11, C=0 -> UB = 5_200_000 > 5_000_000 -> exact scan
  for (let tokenId = 2; tokenId <= 11; tokenId += 1) {
    putTestAccountDelta(small, createDefaultDelta(tokenId));
  }
  expect(accountDisputeGasCharge(small.state)).toBe(5_200_000);
});

test('createCreditorPolicyHooks omits validateLocalCreditorRisk when accountCreditPolicies is empty', () => {
  const emptyView = { entityId: LEFT, config: { mode: 'proposer-based' as const, threshold: 1n, validators: [], shares: {} } };
  expect(createCreditorPolicyHooks(emptyView).validateLocalCreditorRisk).toBeUndefined();

  const configuredView = {
    ...emptyView,
    accountCreditPolicies: {
      [RIGHT]: { usdCreditLimitMinor: '1000', updatedAt: 1 },
    },
  };
  expect(typeof createCreditorPolicyHooks(configuredView).validateLocalCreditorRisk).toBe('function');
});
