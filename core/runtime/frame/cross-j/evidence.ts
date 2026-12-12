import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { getEffectiveEntityInputTxs } from '../../../entity/consensus/output/envelope';
import type { RuntimeReplica, RoutedEntityInput } from '../../types';
import { selectMatchedCrossJAccountInputPairs } from '../../delivery/topology/entity-routing';
import { recordRuntimeSecurityIncident } from '../../observability/security-incidents';

type CrossJPairs = ReturnType<typeof selectMatchedCrossJAccountInputPairs>['pairs'];

export const markCommittedAtomicCrossJAckOutputs = (
  outputs: RoutedEntityInput[],
  pairs: CrossJPairs,
): void => {
  for (const pair of pairs) {
    if (pair.phase !== 'proposal') continue;
    const matched = [pair.sourceAccountFrame, pair.targetAccountFrame].map(expected =>
      outputs.filter(
        output =>
          output.entityId.toLowerCase() === expected.counterpartyEntityId.toLowerCase() &&
          getEffectiveEntityInputTxs(output).some(tx => {
            if (tx.type !== 'accountInput') return false;
            const ack = accountInputAck(tx.data);
            return Boolean(
              ack &&
              tx.data.fromEntityId.toLowerCase() === expected.entityId.toLowerCase() &&
              tx.data.toEntityId.toLowerCase() === expected.counterpartyEntityId.toLowerCase() &&
              ack.height === expected.height &&
              String(ack.frameHash || '').toLowerCase() === expected.stateHash.toLowerCase(),
            );
          }),
      ),
    );
    const sourceCandidates = matched[0] ?? [];
    const targetCandidates = matched[1] ?? [];
    const sourceOutput = sourceCandidates.length === 1 ? sourceCandidates[0] : undefined;
    const targetOutput = targetCandidates.length === 1 ? targetCandidates[0] : undefined;
    if (!sourceOutput || !targetOutput || sourceOutput === targetOutput) {
      throw new Error(`RUNTIME_CROSS_J_ATOMIC_ACK_OUTPUTS_INVALID:${pair.pairKey}`);
    }
    for (const output of [sourceOutput, targetOutput]) {
      output.atomicCrossJurisdictionPair = { phase: 'ack', pairKey: pair.pairKey };
    }
  }
};

export const summarizeAtomicCrossJAccountInput = (
  input: RoutedEntityInput,
  inputIndex: number,
) => ({
  inputIndex,
  entityId: input.entityId,
  signerId: input.signerId,
  fromRuntimeId: input.from ?? '',
  sourceRuntimeFrame: input.sourceRuntimeFrame ?? null,
  accountInputs: getEffectiveEntityInputTxs(input).flatMap(tx => {
    if (tx.type !== 'accountInput') return [];
    const ack = accountInputAck(tx.data);
    const proposal = accountInputProposal(tx.data);
    const crossPulls =
      proposal?.frame.accountTxs.flatMap(accountTx => {
        if (accountTx.type !== 'cross_pull_lock' || !accountTx.data.crossJurisdiction) return [];
        return [{
          leg: accountTx.data.crossJurisdiction.leg,
          orderId: accountTx.data.crossJurisdiction.orderId,
          routeHash: accountTx.data.crossJurisdiction.routeHash,
        }];
      }) ?? [];
    return [{
      kind: tx.data.kind,
      fromEntityId: tx.data.fromEntityId,
      toEntityId: tx.data.toEntityId,
      ackHeight: ack?.height ?? null,
      proposalHeight: proposal?.frame.height ?? null,
      crossPulls,
    }];
  }),
});

export const recordRejectedAtomicCrossJInputs = (
  env: RuntimeReplica,
  code:
    | 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH'
    | 'CROSS_J_ACCOUNT_PAIR_PROTOCOL_REJECTED'
    | 'CROSS_J_ACCOUNT_PAIR_NOT_COMMITTED'
    | 'CROSS_J_INCOMPLETE_COHORT_DROPPED',
  summary: string,
  severity: 'warning' | 'critical' = 'warning',
): void => {
  // A malformed cohort is one incident. Per-leg incidents let one admitted
  // envelope amplify into thousands of durable records and log lines.
  recordRuntimeSecurityIncident(env, {
    domain: 'cross-j',
    code,
    source: 'remote-ingress',
    severity,
    summary,
    entityId: '',
  });
};
